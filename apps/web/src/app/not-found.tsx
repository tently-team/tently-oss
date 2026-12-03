import { LogoMark } from '@/components/brand/logo';
import Link from 'next/link';

export default function NotFound() {
  return (
    <div className="flex min-h-[70vh] flex-col items-center justify-center px-6 text-center">
      <LogoMark size={32} />
      <h1 className="mt-5 text-lg font-semibold text-foreground">Page not found</h1>
      <p className="mt-1 max-w-sm text-sm text-muted-foreground">
        The route you followed doesn&apos;t exist.
      </p>
      <Link
        href="/overview"
        className="mt-6 inline-flex h-8 items-center rounded-md bg-foreground px-3.5 text-[13px] font-medium text-background transition-opacity hover:opacity-85"
      >
        Back to overview
      </Link>
    </div>
  );
}
