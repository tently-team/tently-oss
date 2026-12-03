import { render } from '@react-email/render';
import { InviteEmail, type InviteEmailProps } from './templates/invite.js';

/** Render the invite email to an HTML string (email-client-safe). */
export function renderInvite(props: InviteEmailProps): Promise<string> {
  return render(<InviteEmail {...props} />);
}
