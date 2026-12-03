'use client';

import { useTheme } from 'next-themes';
import { Toaster as Sonner } from 'sonner';

type ToasterProps = React.ComponentProps<typeof Sonner>;

export function Toaster(props: ToasterProps) {
  const { theme = 'dark' } = useTheme();

  return (
    <Sonner
      theme={theme as ToasterProps['theme']}
      className="toaster group"
      position="bottom-right"
      toastOptions={{
        classNames: {
          toast:
            'group toast group-[.toaster]:bg-overlay group-[.toaster]:text-foreground group-[.toaster]:border-border-strong group-[.toaster]:shadow-2xl group-[.toaster]:rounded-lg',
          description: 'group-[.toast]:text-muted-foreground',
          actionButton: 'group-[.toast]:bg-foreground group-[.toast]:text-background',
          cancelButton: 'group-[.toast]:bg-surface-3 group-[.toast]:text-muted-foreground',
        },
      }}
      {...props}
    />
  );
}
