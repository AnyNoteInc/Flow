import { z } from 'zod';

// S8-01: versions of the application from the releases of its repository on GitHub.
export const updateNotes = 20_000;
const version = z.string().regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}$/);
/** The number of a pilot build. A signed release and a build made on a person's own computer have none. */
const build = z.int().positive().max(9_999_999).nullable();
/** GitHub does not answer, does not show the releases, asks to wait, answers with something else; the file differs; no space. */
export const updateFailure = z.enum(['offline', 'access', 'limit', 'answer', 'damaged', 'disk']);
export const updatesStatus = z.strictObject({
  version: z.string().min(1).max(60), build, channel: z.enum(['pilot', 'stable']),
  /** Only an installed build outside the test profile asks for updates. */
  configured: z.boolean(),
  state: z.enum(['idle', 'checking', 'downloading', 'ready']),
  checkedAt: z.iso.datetime().optional(), failure: updateFailure.optional(),
  /** Without a size the release has no installer for this computer that can be checked. */
  latest: z.strictObject({ version, build, published: z.iso.datetime(), notes: z.string().max(updateNotes),
    size: z.int().positive().optional() }).optional(),
  progress: z.number().min(0).max(1).optional(),
});
export type UpdatesStatus = z.infer<typeof updatesStatus>;
export type UpdateFailure = z.infer<typeof updateFailure>;
export const releaseName = ({ version, build }: { version: string; build: number | null }) => version + (build ? ' · сборка ' + build : '');

/** What the core reads from the list of releases; everything else in the answer of GitHub is left out. */
export const githubReleases = z.array(z.object({
  tag_name: z.string().max(200), draft: z.boolean(), prerelease: z.boolean(), published_at: z.iso.datetime().nullable(), body: z.string().nullish(),
  assets: z.array(z.object({ name: z.string().max(200), size: z.int().nonnegative(), state: z.string(), digest: z.string().nullish(),
    browser_download_url: z.string().max(1000) })),
})).max(100);
