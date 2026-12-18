import crypto from 'crypto';
import nodemailer from 'nodemailer';

export interface MailConfig {
  configured: boolean;
  provider: 'gmail' | 'custom_smtp' | 'none';
  host: string;
  port: number;
  secure: boolean;
  authUser: string;
  authPass: string;
  senderName: string;
  fromHeader: string;
}

export interface SmtpVerifyResult {
  smtpConfigured: boolean;
  smtpVerified: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  senderName: string;
  provider: 'gmail' | 'custom_smtp' | 'none';
  smtpError?: string;
  checkedAt: string;
}

let cachedTransporter: nodemailer.Transporter | null = null;
let cachedConfigKey = '';
let lastVerifyState: { smtpVerified: boolean; smtpError?: string; checkedAt?: string } = {
  smtpVerified: false,
};

function stripOuterQuotes(val?: string): string {
  return (val || '').trim().replace(/^['"]+|['"]+$/g, '').trim();
}

function sanitizeSenderName(raw?: string): string {
  const cleaned = stripOuterQuotes(raw || 'Netbybit')
    .replace(/[\r\n"<>]/g, '')
    .trim();
  return cleaned || 'Netbybit';
}

export function getMailConfig(): MailConfig {
  const senderName = sanitizeSenderName(process.env.SENDER_NAME);
  const gmailUser = stripOuterQuotes(process.env.GMAIL_USER);
  const rawGmailPass = stripOuterQuotes(
    process.env.GMAIL_APP_PASSWORD || process.env.GMAIL_APP_PAS || process.env.SMTP_PASS || ''
  );
  const gmailPass = rawGmailPass.replace(/\s+/g, '');

  if (gmailUser && gmailPass) {
    return {
      configured: true,
      provider: 'gmail',
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      authUser: gmailUser,
      authPass: gmailPass,
      senderName,
      fromHeader: `"${senderName}" <${gmailUser}>`,
    };
  }

  const smtpHost = (process.env.SMTP_HOST || '').trim();
  const smtpUser = (process.env.SMTP_USER || '').trim();
  const smtpPass = (process.env.SMTP_PASS || '').replace(/\s+/g, '');
  const smtpPort = parseInt(process.env.SMTP_PORT || '465', 10) || 465;
  const smtpSecure = process.env.SMTP_SECURE ? process.env.SMTP_SECURE === 'true' : smtpPort === 465;

  if (smtpHost && smtpUser && smtpPass) {
    return {
      configured: true,
      provider: 'custom_smtp',
      host: smtpHost,
      port: smtpPort,
      secure: smtpSecure,
      authUser: smtpUser,
      authPass: smtpPass,
      senderName,
      fromHeader: `"${senderName}" <${smtpUser}>`,
    };
  }

  return {
    configured: false,
    provider: 'none',
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    authUser: gmailUser,
    authPass: '',
    senderName,
    fromHeader: `"${senderName}" <noreply@netbybit.com>`,
  };
}

export function getSmtpTransporter(forceRefresh = false): {
  transporter: nodemailer.Transporter | null;
  config: MailConfig;
} {
  const config = getMailConfig();
  const passFingerprint = config.authPass
    ? crypto.createHash('sha256').update(config.authPass).digest('hex').slice(0, 12)
    : 'none';
  const configKey = `${config.provider}|${config.host}|${config.port}|${config.secure}|${config.authUser}|${passFingerprint}|${config.senderName}`;

  if (!config.configured) {
    cachedTransporter = null;
    cachedConfigKey = '';
    return { transporter: null, config };
  }

  if (forceRefresh || !cachedTransporter || cachedConfigKey !== configKey) {
    try {
      cachedTransporter = nodemailer.createTransport({
        host: config.host,
        port: config.port,
        secure: config.secure,
        auth: {
          user: config.authUser,
          pass: config.authPass,
        },
        connectionTimeout: 8000,
        greetingTimeout: 8000,
        socketTimeout: 12000,
      });
      cachedConfigKey = configKey;
    } catch (err: any) {
      console.error('[SMTP TRANSPORTER INIT ERROR]', err?.message || err);
      cachedTransporter = null;
      cachedConfigKey = '';
    }
  }

  return { transporter: cachedTransporter, config };
}

export async function verifySmtpConnection(forceRefresh = true): Promise<SmtpVerifyResult> {
  const checkedAt = new Date().toISOString();
  const { transporter, config } = getSmtpTransporter(forceRefresh);

  if (!config.configured || !transporter) {
    const missingReason = !process.env.GMAIL_USER
      ? 'GMAIL_USER environment variable is missing.'
      : !(process.env.GMAIL_APP_PASSWORD || process.env.GMAIL_APP_PAS || process.env.SMTP_PASS)
      ? 'GMAIL_APP_PASSWORD (or SMTP_PASS) environment variable is missing.'
      : 'SMTP transport is not configured.';

    console.warn(`[SMTP VERIFY] Not configured: ${missingReason}`);
    lastVerifyState = { smtpVerified: false, smtpError: missingReason, checkedAt };
    return {
      smtpConfigured: false,
      smtpVerified: false,
      smtpHost: config.host,
      smtpPort: config.port,
      smtpSecure: config.secure,
      senderName: config.senderName,
      provider: config.provider,
      smtpError: missingReason,
      checkedAt,
    };
  }

  try {
    await transporter.verify();
    console.log(`[SMTP VERIFY SUCCESS] Connected to ${config.host}:${config.port} (secure=${config.secure}) as "${config.senderName}"`);
    lastVerifyState = { smtpVerified: true, checkedAt };
    return {
      smtpConfigured: true,
      smtpVerified: true,
      smtpHost: config.host,
      smtpPort: config.port,
      smtpSecure: config.secure,
      senderName: config.senderName,
      provider: config.provider,
      checkedAt,
    };
  } catch (err: any) {
    const errMsg = err?.message || 'SMTP connection verification failed';
    console.error('[SMTP VERIFY ERROR]', {
      host: config.host,
      port: config.port,
      secure: config.secure,
      code: err?.code,
      command: err?.command,
      responseCode: err?.responseCode,
      message: errMsg,
    });
    lastVerifyState = { smtpVerified: false, smtpError: errMsg, checkedAt };
    return {
      smtpConfigured: true,
      smtpVerified: false,
      smtpHost: config.host,
      smtpPort: config.port,
      smtpSecure: config.secure,
      senderName: config.senderName,
      provider: config.provider,
      smtpError: errMsg,
      checkedAt,
    };
  }
}

export function getCachedSmtpStatus(): {
  smtpConfigured: boolean;
  smtpVerified: boolean;
  senderName: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpError?: string;
  checkedAt?: string;
} {
  const config = getMailConfig();
  return {
    smtpConfigured: config.configured,
    smtpVerified: config.configured ? lastVerifyState.smtpVerified : false,
    senderName: config.senderName,
    smtpHost: config.host,
    smtpPort: config.port,
    smtpSecure: config.secure,
    ...(lastVerifyState.smtpError ? { smtpError: lastVerifyState.smtpError } : {}),
    ...(lastVerifyState.checkedAt ? { checkedAt: lastVerifyState.checkedAt } : {}),
  };
}

/**
 * Redacts the raw GMAIL_USER / SMTP_USER address from outgoing text and HTML
 * so private sender credentials never appear inside email bodies or footers.
 */
export function redactSenderAddress(content: string): string {
  if (!content) return content;
  const candidates = [
    (process.env.GMAIL_USER || '').trim(),
    (process.env.SMTP_USER || '').trim(),
  ].filter((v) => v.length > 0 && v.includes('@'));

  let sanitized = content;
  const senderName = sanitizeSenderName(process.env.SENDER_NAME);
  for (const addr of candidates) {
    const escaped = addr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    sanitized = sanitized.replace(new RegExp(`mailto:${escaped}`, 'gi'), '#');
    sanitized = sanitized.replace(new RegExp(escaped, 'gi'), `${senderName} Automated System`);
  }
  return sanitized;
}
