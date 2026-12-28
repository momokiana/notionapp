/** A provider may ask Astra to resolve specific references at preflight.
 * This is an observation, never a failed write or a new authorization.
 * Only providers which already validated the entire proposal can echo it. */
export class ChoiceRequired<T extends { code: string; instruction: string }> extends Error {
  readonly feedback: T;
  readonly keepProposal: boolean;
  constructor(message: string, feedback: T, keepProposal = false) {
    super(message);
    this.feedback = feedback;
    this.keepProposal = keepProposal;
  }
}
