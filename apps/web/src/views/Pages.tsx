import { lazy, Suspense, useEffect, useState } from 'react';
import { loadEditorFonts } from '../editor/fonts';
import { Skeleton } from '../ui/Card';
import { PagesList } from './PagesList';

// the editor (Konva) loads only when a page is opened, so the main bundle stays small
const Editor = lazy(() => import('../editor/Editor').then((m) => ({ default: m.Editor })));

/** Pages: list (PagesList) or the editor of the open page. */
export function Pages({ openId, onOpen }: { openId: string | null; onOpen: (id: string | null) => void }) {
  const [fontsReady, setFontsReady] = useState(false);
  useEffect(() => {
    if (openId) void loadEditorFonts().then(() => setFontsReady(true));
  }, [openId]);
  if (openId)
    return fontsReady ? (
      <Suspense fallback={<Skeleton h={480} style={{ borderRadius: 20 }} />}>
        <Editor key={openId} pageId={openId} onClose={() => onOpen(null)} />
      </Suspense>
    ) : (
      <Skeleton h={480} style={{ borderRadius: 20 }} />
    );
  return <PagesList />;
}
