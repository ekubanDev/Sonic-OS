import { Form } from 'react-bootstrap';

export const PASSWORD_MIN = 12;

/** Client-side checks mirror the server policy for fast feedback; the server remains authoritative. */
export function passwordProblem(password: string, confirm: string): string | null {
  if (password.length < PASSWORD_MIN) return `Password must be at least ${PASSWORD_MIN} characters`;
  if (password.length > 128) return 'Password must be at most 128 characters';
  if (password !== confirm) return 'Passwords do not match';
  return null;
}

interface Props {
  password: string;
  confirm: string;
  onPassword: (v: string) => void;
  onConfirm: (v: string) => void;
  label?: string;
}

export function PasswordFields({ password, confirm, onPassword, onConfirm, label = 'Password' }: Props) {
  return (
    <>
      <Form.Group className="mb-3" controlId="password">
        <Form.Label>{label}</Form.Label>
        <Form.Control
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(e) => onPassword(e.target.value)}
          minLength={PASSWORD_MIN}
          maxLength={128}
          required
        />
        <Form.Text muted>At least {PASSWORD_MIN} characters. A passphrase of several words works well.</Form.Text>
      </Form.Group>
      <Form.Group className="mb-3" controlId="confirm">
        <Form.Label>Confirm {label.toLowerCase()}</Form.Label>
        <Form.Control type="password" autoComplete="new-password" value={confirm} onChange={(e) => onConfirm(e.target.value)} required />
      </Form.Group>
    </>
  );
}
