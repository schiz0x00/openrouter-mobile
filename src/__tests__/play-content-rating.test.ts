/* Drift alarm: `app-store/play-content-rating.md` must stay true of the
 * Connect screen's `MANAGEMENT_CONSEQUENCE` — a Management key can create,
 * edit and delete every key. Jest's Node env provides `fs`/`__dirname`/
 * `require`; the tsconfig restricts `types` to `jest`, so they are declared
 * narrowly here. */

declare const __dirname: string;
declare function require(moduleId: string): unknown;

const fs = require('fs') as {
  readFileSync: (path: string, encoding: string) => string;
};

const read = (relative: string): string => fs.readFileSync(`${__dirname}/${relative}`, 'utf8');

const doc = read('../../app-store/play-content-rating.md');
const listing = read('../../app-store/play-store-listing.md').replace(/\s+/g, ' ');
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

  it('answers the category question with Business, agreeing with the listing doc', () => {
    // The listing doc mandates Business; both submission docs must agree.
    expect(listing).toContain('| App category | **Business** |');
    expect(normalized).toContain('Which category best describes your app? | **Business**');
    expect(normalized).not.toContain('Utility / Productivity / Developer tool');
  });
});
