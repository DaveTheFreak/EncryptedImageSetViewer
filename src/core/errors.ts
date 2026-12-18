/**
 * Distinct error types for the two failure modes of package opening.
 * Never conflate them: wrong password vs. corrupt bytes.
 */
export class AuthenticationError extends Error {
  constructor(message = 'Authentication failed') {
    super(message);
    this.name = 'AuthenticationError';
  }
}

export class MalformedPackageError extends Error {
  constructor(message = 'Malformed package') {
    super(message);
    this.name = 'MalformedPackageError';
  }
}
