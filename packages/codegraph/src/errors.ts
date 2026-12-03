/** Thrown when the code graph can't answer a query (e.g. symbol not found). */
export class CodeGraphError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodeGraphError';
  }
}
