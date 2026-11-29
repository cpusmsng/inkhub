import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Page } from '@inkhub/protocol';
import { PAGE_TEMPLATE_DIR } from '@inkhub/render-core/fonts';
import { z } from 'zod';

/**
 * Page template gallery ("local template gallery", F6). Templates are JSON in the repo
 * (`packages/render-core/assets/page-templates`), loaded once at startup. A new page from a
 * template is a plain import (`POST /api/pages` with the whole Page JSON).
 */

const TemplateFile = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,40}$/),
  name: z.string().min(1).max(60),
  description: z.string().max(300).default(''),
  /** what the template needs (sources, settings) – shown in the gallery */
  needs: z.array(z.string().max(200)).max(10).default([]),
  page: z.record(z.string(), z.unknown()),
});

export interface PageTemplate {
  id: string;
  name: string;
  description: string;
  needs: string[];
  page: Page;
}

export function loadPageTemplates(dir = PAGE_TEMPLATE_DIR): PageTemplate[] {
  const out: PageTemplate[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    const t = TemplateFile.parse(JSON.parse(readFileSync(join(dir, file), 'utf8')));
    // a broken template = an error at startup (tests catch it), not a silently missing gallery
    out.push({ id: t.id, name: t.name, description: t.description, needs: t.needs, page: Page.parse({ ...t.page, id: t.id }) });
  }
  return out;
}
