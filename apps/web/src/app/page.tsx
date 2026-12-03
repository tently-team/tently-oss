import { redirect } from 'next/navigation';

/**
 * The dashboard has no landing of its own (marketing lives in `apps/landing`).
 * `/` goes straight to the console; `AuthGate` bounces a signed-out visitor to
 * `/login` from there.
 */
export default function RootPage() {
  redirect('/overview');
}
