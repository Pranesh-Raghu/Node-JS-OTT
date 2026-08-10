// Backfills titles.synopsis from the OMDb API (same source and lookup
// strategy as scripts/fetch-imdb-ratings.js - OMDb's `Plot` field, short
// form, is exactly the "premise" text this catalog was missing). Falls
// back to TMDB's `overview` for the handful of real, already-released
// titles OMDb simply doesn't index (mostly animated direct-to-video
// films - e.g. "Ultimate Avengers 2") - NOT used for imdb_rating anywhere
// in this codebase, deliberately: TMDB's vote_average is a different,
// unrelated rating (see fetch-imdb-ratings.js's own comment on that), but
// a plot summary has no such ambiguity.
//
// Idempotent and resumable: skips any title that already has a synopsis,
// so it's safe to re-run - same reasoning as fetch-imdb-ratings.js re:
// OMDb's free tier capping at 1,000 requests/day.
'use strict';
require('dotenv').config();
const { pool } = require('../src/db/pool');

const API_KEY = process.env.OMDB_API_KEY;
const TMDB_API_KEY = process.env.TMDB_API_KEY;
const DELAY_MS = 100; // OMDb has no published rate limit, but avoid hammering it regardless
const DAILY_REQUEST_CAP = 950; // stay under the free tier's 1,000/day with a small safety margin

if (!API_KEY) {
    console.error('OMDB_API_KEY is not set in .env - sign up for a free key at https://www.omdbapi.com/apikey.aspx');
    process.exit(1);
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractYear(releaseDate) {
    const m = String(releaseDate).match(/(\d{4})/);
    return m ? m[1] : null;
}

async function omdbLookup(title, year) {
    // plot=short keeps this a one-line premise, not OMDb's multi-sentence
    // "full" plot - matches what a catalog listing needs, not a recap.
    const params = new URLSearchParams({ apikey: API_KEY, t: title, type: 'movie', plot: 'short' });
    if (year) params.set('y', year);
    const res = await fetch(`https://www.omdbapi.com/?${params}`);
    if (!res.ok) throw new Error(`OMDb request failed: ${res.status}`);
    const json = await res.json();
    if (json.Response === 'False') return null;
    return json.Plot && json.Plot !== 'N/A' ? json.Plot : null;
}

// Same festival-premiere-vs-wide-release year mismatch fetch-imdb-ratings.js
// guards against (see its comment) - retry title-only before giving up,
// except for titles dated after this year (unreleased placeholders, which
// can't have a real OMDb entry - a title-only hit there is always a stale
// match on an older film of the same name, per Ghost Rider's history).
async function lookupByTitleAndYear(title, year) {
    const exact = await omdbLookup(title, year);
    if (exact) return exact;
    if (!year || Number(year) > new Date().getFullYear()) return null;
    return omdbLookup(title, null);
}

// Same normalized-title + closest-year matching heuristic used by
// scripts/fetch-tmdb-media.js's pickBestMatch - kept local rather than
// imported since that function isn't exported and this is the only other
// caller so far.
function pickBestTmdbMatch(results, title, year) {
    if (results.length === 0) return null;
    const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
    const targetNorm = norm(title);
    const exactTitleMatches = results.filter((r) => norm(r.title) === targetNorm);
    const pool = exactTitleMatches.length > 0 ? exactTitleMatches : results;
    if (year) {
        pool.sort((a, b) => {
            const ay = (a.release_date || '').slice(0, 4) || '0';
            const by = (b.release_date || '').slice(0, 4) || '0';
            return Math.abs(Number(ay) - Number(year)) - Math.abs(Number(by) - Number(year));
        });
    }
    return pool[0];
}

async function tmdbSynopsis(title, year) {
    if (!TMDB_API_KEY) return null;
    // Same future-dated guard as lookupByTitleAndYear above, for the same
    // reason plus one more: TMDB pages for unannounced sequels are often
    // crowd-edited speculation, not confirmed plot info - one such fetch
    // during this feature's own testing came back "T'Challa's son,
    // T'Challa..." for an unannounced Black Panther sequel. A title-only
    // TMDB match on an unreleased title isn't just riskier, it's already
    // been observed to be actively wrong.
    if (!year || Number(year) > new Date().getFullYear()) return null;
    const params = new URLSearchParams({ api_key: TMDB_API_KEY, query: title });
    if (year) params.set('year', year);
    const res = await fetch(`https://api.themoviedb.org/3/search/movie?${params}`);
    if (!res.ok) return null;
    const json = await res.json();
    const best = pickBestTmdbMatch(json.results || [], title, year);
    return best && best.overview ? best.overview : null;
}

async function main() {
    const [titles] = await pool.execute(
        'SELECT id, title, release_date FROM titles WHERE synopsis IS NULL AND deleted_at IS NULL ORDER BY id ASC'
    );
    console.log(`${titles.length} titles missing a synopsis.`);

    let updated = 0;
    let notFound = 0;
    let errored = 0;
    let requestCount = 0;

    for (const t of titles) {
        if (requestCount >= DAILY_REQUEST_CAP) {
            console.log(`Hit the ${DAILY_REQUEST_CAP}-request safety cap for this run - re-run tomorrow to continue.`);
            break;
        }

        // A transient network blip (seen in practice: undici ECONNRESET) on
        // one title shouldn't abort the whole run and lose progress on
        // every title after it - catch per-title, log, and move on. The
        // title stays NULL and is picked up again on the next run (this
        // script is idempotent on synopsis IS NULL), so nothing is lost,
        // just deferred.
        try {
            // eslint-disable-next-line no-await-in-loop -- deliberately sequential, see DELAY_MS
            let plot = await lookupByTitleAndYear(t.title, extractYear(t.release_date));
            requestCount += 1;

            if (!plot) {
                // eslint-disable-next-line no-await-in-loop
                plot = await tmdbSynopsis(t.title, extractYear(t.release_date));
                requestCount += 1;
                if (plot) console.log(`  found via TMDB fallback: "${t.title}"`);
            }

            if (!plot) {
                notFound += 1;
                console.log(`  no synopsis found: "${t.title}"`);
            } else {
                // eslint-disable-next-line no-await-in-loop
                await pool.execute('UPDATE titles SET synopsis = ? WHERE id = ?', [plot, t.id]);
                updated += 1;
            }
        } catch (err) {
            errored += 1;
            console.log(`  ERROR: "${t.title}" -> ${err.message}`);
        }

        // eslint-disable-next-line no-await-in-loop
        await sleep(DELAY_MS);
    }

    console.log(`Updated ${updated} titles, ${notFound} had no match, ${errored} errored, ${requestCount} requests used.`);
    await pool.end();
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
