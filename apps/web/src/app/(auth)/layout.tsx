import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Sign in — Tently',
  description: 'Sign in to your Tently decision console.',
};

/** Auth screens share the landing's dark-cinematic treatment. */
export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="dark bg-[#07080a] text-foreground">
      <style>{'html{color-scheme:dark}body{background:#07080a}'}</style>
      {children}
    </div>
  );
}
