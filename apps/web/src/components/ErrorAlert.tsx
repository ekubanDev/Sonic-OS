import { Alert } from 'react-bootstrap';
import { ApiError } from '../api/client';

/** Renders an API/validation error; validation details become a list. */
export function ErrorAlert({ error }: { error: unknown }) {
  if (!error) return null;
  const details = error instanceof ApiError ? error.details : [];
  const message = error instanceof Error ? error.message : 'Something went wrong';
  return (
    <Alert variant="danger" role="alert">
      {details.length > 1 ? (
        <ul className="mb-0 ps-3">{details.map((d) => <li key={d}>{d}</li>)}</ul>
      ) : (
        message
      )}
    </Alert>
  );
}
