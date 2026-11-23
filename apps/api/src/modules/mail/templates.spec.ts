import { esc, MailTemplates } from './templates';

describe('mail templates', () => {
  it('escapes HTML in user-controlled values', () => {
    expect(esc(`<img src=x onerror="alert('x')">&`)).toBe('&lt;img src=x onerror=&quot;alert(&#39;x&#39;)&quot;&gt;&amp;');
    const m = MailTemplates.invitation('a@b.co', '<script>evil()</script>', 'Label <b>', 'Admin', 'http://web', 't'.repeat(43));
    expect(m.html).not.toContain('<script>');
    expect(m.html).toContain('&lt;script&gt;');
  });

  it('places tokens in the URL fragment, not the query string', () => {
    const m = MailTemplates.passwordReset('a@b.co', 'Ana', 'http://web/', 'T'.repeat(43));
    expect(m.text).toContain(`http://web/reset-password#token=${'T'.repeat(43)}`);
    expect(m.text).not.toContain('?token=');
  });
});
