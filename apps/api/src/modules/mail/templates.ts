import type { MailMessage } from './mailer';

/**
 * Email bodies. Every interpolated user-controlled value (names, workspace
 * names) goes through `esc()` to prevent HTML injection into emails.
 *
 * Links carry the one-time token in the URL *fragment* (`#token=...`).
 * Fragments are never sent to servers, so tokens do not end up in web-server
 * access logs, proxies, or Referer headers.
 */
export function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const link = (base: string, path: string, token: string): string => `${base.replace(/\/$/, '')}${path}#token=${token}`;

const layout = (title: string, body: string): string =>
  `<!doctype html><html><body style="font-family:system-ui,sans-serif;max-width:560px;margin:auto">
<h2>SONIC OS</h2><h3>${esc(title)}</h3>${body}
<p style="color:#888;font-size:12px">If you did not expect this email you can ignore it.</p></body></html>`;

export const MailTemplates = {
  verifyEmail(to: string, name: string, webUrl: string, token: string): MailMessage {
    const url = link(webUrl, '/verify-email', token);
    return {
      to,
      subject: 'Verify your SONIC OS email address',
      text: `Hi ${name},\n\nConfirm your email address: ${url}\n\nThis link expires in 24 hours.`,
      html: layout('Verify your email', `<p>Hi ${esc(name)},</p><p><a href="${esc(url)}">Confirm your email address</a>. This link expires in 24 hours.</p>`),
    };
  },

  accountExists(to: string, webUrl: string): MailMessage {
    const url = `${webUrl.replace(/\/$/, '')}/forgot-password`;
    return {
      to,
      subject: 'Sign-up attempt for your SONIC OS account',
      text: `Someone tried to create a SONIC OS account with this email, but you already have one.\nForgot your password? ${url}`,
      html: layout('You already have an account', `<p>Someone tried to sign up with this email, but an account already exists.</p><p><a href="${esc(url)}">Reset your password</a> if you have forgotten it.</p>`),
    };
  },

  passwordReset(to: string, name: string, webUrl: string, token: string): MailMessage {
    const url = link(webUrl, '/reset-password', token);
    return {
      to,
      subject: 'Reset your SONIC OS password',
      text: `Hi ${name},\n\nReset your password: ${url}\n\nThis link expires in 30 minutes. Resetting signs you out everywhere.`,
      html: layout('Reset your password', `<p>Hi ${esc(name)},</p><p><a href="${esc(url)}">Choose a new password</a>. This link expires in 30 minutes and resetting signs you out of all devices.</p>`),
    };
  },

  passwordChanged(to: string, name: string): MailMessage {
    return {
      to,
      subject: 'Your SONIC OS password was changed',
      text: `Hi ${name},\n\nYour password was just changed and all sessions were signed out. If this was not you, reset your password immediately and contact support.`,
      html: layout('Password changed', `<p>Hi ${esc(name)},</p><p>Your password was just changed and all sessions were signed out. If this was not you, reset your password immediately.</p>`),
    };
  },

  invitation(to: string, inviterName: string, tenantName: string, roleName: string, webUrl: string, token: string): MailMessage {
    const url = link(webUrl, '/accept-invite', token);
    return {
      to,
      subject: `You're invited to ${tenantName} on SONIC OS`,
      text: `${inviterName} invited you to join "${tenantName}" as ${roleName}.\nAccept: ${url}\n\nThis invitation expires in 7 days.`,
      html: layout(`Join ${tenantName}`, `<p>${esc(inviterName)} invited you to join <strong>${esc(tenantName)}</strong> as <strong>${esc(roleName)}</strong>.</p><p><a href="${esc(url)}">Accept the invitation</a>. It expires in 7 days.</p>`),
    };
  },
};
