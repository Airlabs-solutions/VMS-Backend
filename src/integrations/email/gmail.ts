import nodemailer from "nodemailer";
import { SUPER_ADMIN_EMAIL } from "../../config/constants";
import { env } from "../../config/env";
import { AppError } from "../../lib/errors";
import { logger } from "../../lib/logger";

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatRiyadhTimestamp(date: Date) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Riyadh",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

function buildSuperAdminCodeHtml(code: string, recipient: string, requestedAt: string) {
  const safeCode = escapeHtml(code);
  const safeRecipient = escapeHtml(recipient);
  const safeTime = escapeHtml(requestedAt);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AxetPro super admin sign-in code</title>
  <style>
    @media only screen and (max-width: 600px) {
      .email-outer { padding: 0 !important; }
      .email-card { width: 100% !important; max-width: 100% !important; border-radius: 0 !important; border-left: 0 !important; border-right: 0 !important; }
      .email-header { padding: 18px 18px !important; }
      .email-body { padding: 22px 18px 20px 18px !important; }
      .email-footer { padding: 14px 18px !important; }
      .email-otp { font-size: 28px !important; letter-spacing: 6px !important; padding-left: 6px !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background-color:#F2F4F3;color:#141D29;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','IBM Plex Sans',Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">
    Your AxetPro super admin sign-in code is ${safeCode}. Valid for 5 minutes.
  </div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="email-outer" style="background-color:#F2F4F3;padding:28px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="email-card" style="max-width:520px;background-color:#FFFFFF;border:1px solid #D8DFDD;border-radius:10px;overflow:hidden;">
          <tr>
            <td class="email-header" style="background-color:#202B3A;padding:20px 28px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td style="font-size:20px;font-weight:700;letter-spacing:-0.01em;color:#F1F5F4;line-height:1.2;">
                    AxetPro
                  </td>
                  <td align="right" style="font-size:12px;font-weight:500;color:#B8C4D0;line-height:1.2;">
                    Super admin security
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="height:3px;background-color:#0F6B5E;font-size:0;line-height:0;">&nbsp;</td>
          </tr>
          <tr>
            <td class="email-body" style="padding:28px 28px 24px 28px;">
              <h1 style="margin:0 0 10px 0;font-size:22px;line-height:1.3;font-weight:700;color:#141D29;letter-spacing:-0.01em;">
                Super admin sign-in code
              </h1>
              <p style="margin:0 0 22px 0;font-size:14px;line-height:1.6;color:#52606D;">
                Use the one-time verification code below to sign in to AxetPro Admin with <strong style="color:#141D29;font-weight:600;word-break:break-word;">${safeRecipient}</strong>.
              </p>

              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#F2F4F3;border:1px solid #D8DFDD;border-radius:8px;">
                <tr>
                  <td align="center" style="padding:22px 12px;">
                    <div style="font-size:12px;font-weight:500;color:#52606D;margin-bottom:8px;">
                      6-digit verification code
                    </div>
                    <div class="email-otp" style="font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Courier New',monospace;font-size:34px;line-height:1.15;font-weight:700;letter-spacing:8px;color:#0F6B5E;padding-left:8px;white-space:nowrap;">
                      ${safeCode}
                    </div>
                  </td>
                </tr>
              </table>

              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:20px;border-top:1px solid #D8DFDD;">
                <tr>
                  <td style="padding-top:16px;font-size:13px;line-height:1.6;color:#52606D;">
                    <strong style="color:#141D29;font-weight:600;">Expires in 5 minutes.</strong> This code works once and cannot be reused.
                  </td>
                </tr>
                <tr>
                  <td style="padding-top:8px;font-size:13px;line-height:1.6;color:#52606D;">
                    If you did not request this sign-in code, ignore this email. No account access is granted without entering the code.
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td class="email-footer" style="background-color:#F8FAF9;border-top:1px solid #D8DFDD;padding:14px 28px;font-size:12px;line-height:1.5;color:#52606D;">
              Requested on ${safeTime} (Asia/Riyadh), AxetPro Operations Platform
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/** Sends the sign-in code through Gmail. Returns false when mail is not configured outside production. */
export async function sendSuperAdminCode(code: string, to = SUPER_ADMIN_EMAIL) {
  if (!env.GMAIL_USER || !env.GMAIL_APP_PASSWORD) {
    if (!env.isProduction) return false;
    throw new AppError(503, "EMAIL_NOT_CONFIGURED", "Sign-in email is not configured");
  }
  const transport = nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: { user: env.GMAIL_USER, pass: env.GMAIL_APP_PASSWORD },
  });
  const requestedAt = formatRiyadhTimestamp(new Date());
  try {
    await transport.sendMail({
      from: `AxetPro Admin <${env.GMAIL_USER}>`,
      to,
      subject: `AxetPro super admin sign-in code: ${code}`,
      text: [
        "AxetPro Super Admin Sign-in Code",
        "",
        `Your verification code is: ${code}`,
        "",
        `Account: ${to}`,
        "Expires in: 5 minutes (single use)",
        `Requested: ${requestedAt} (Asia/Riyadh)`,
        "",
        "If you did not request this sign-in code, ignore this email.",
      ].join("\n"),
      html: buildSuperAdminCodeHtml(code, to, requestedAt),
    });
    return true;
  } catch (error) {
    logger.error({ message: error instanceof Error ? error.message : "email failed" }, "Super admin email failed");
    throw new AppError(503, "EMAIL_FAILED", "The sign-in code could not be sent");
  }
}
