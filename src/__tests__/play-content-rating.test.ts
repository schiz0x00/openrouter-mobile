/**
 * `app-store/play-content-rating.md` is the transcription source for Play's
 * content-rating questionnaire and target-audience answers, so its account
 * of the Management key's powers has to stay true of the Connect screen's
 * own disclosure (`MANAGEMENT_CONSEQUENCE` in `src/app/connect.tsx`): a
 * Management key can create, **edit** and delete every key. These tests
 * are the drift alarm (mirroring `play-data-safety.test.ts`): if either
 * text drops a capability, the questionnaire answers and the in-app
 * warning stop telling the same story.
 *
 * Jest's Node environment provides `fs`/`__dirname`/`require`; the app
 * tsconfig restricts `types` to `jest`, so the two globals used are
 * declared narrowly here, following the sibling test.
 */

declare const __dirname: string;
declare function require(moduleId: string): unknown;

const fs = require('fs') as {
  readFileSync: (path: string, encoding: string) => string;
};

const read = (relative: string): string => fs.readFileSync(`${__dirname}/${relative}`, 'utf8');

const doc = read('../../app-store/play-content-rating.md');
/** The doc is hard-wrapped prose; phrase checks run on collapsed whitespace. */
const normalized = doc.replace(/\s+/g, ' ');
const connect = read('../app/connect.tsx').replace(/\s+/g, ' ');

describe('play content rating — management-key powers', () => {
  it("matches the Connect screen's MANAGEMENT_CONSEQUENCE capability list", () => {
    expect(connect).toContain('can create, edit and delete every key');
    expect(normalized).toContain('can create, edit and delete every key');
    expect(normalized).toContain('can create, edit and delete keys');
  });

  it('never understates the key as create-and-delete only', () => {
    expect(normalized).not.toContain('create and delete');
  });
});
