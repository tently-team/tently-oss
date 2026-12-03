'use client';

import { useEffect } from 'react';

/**
 * Sets the browser-tab title for a client-rendered route. The (app) pages are
 * client components without route metadata, so without this every tab shows the
 * root default. Render once near the top of a page with its own title.
 */
export function DocumentTitle({ title }: { title: string }) {
  useEffect(() => {
    document.title = title;
  }, [title]);
  return null;
}
