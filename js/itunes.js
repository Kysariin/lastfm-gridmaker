/**
 * Cover art fallback via the iTunes Search API.
 *
 * Last.fm has no artwork for many small releases (self-released singles and EPs
 * especially), and album.getInfo returns an empty image for them too. Apple's
 * catalog often does have them, and its search API needs no key and sends
 * CORS headers, as does its image CDN, so it can be queried from the browser
 * and drawn onto the canvas without blocking the PNG export.
 *
 * API reference: https://performance-partners.apple.com/search-api
 */

const SEARCH_URL = 'https://itunes.apple.com/search';
const RESULT_LIMIT = 10;

/** iTunes returns 100px artwork URLs; the size is part of the path and can be swapped. */
const ARTWORK_SIZE = '600x600bb';

/**
 * Reduce a title or artist name to a form that survives catalog differences:
 * lowercase, no accents, no "- EP" / "- Single" suffix, no (Deluxe Edition) or
 * [Remastered] notes, "&" as "and", and only letters and digits.
 */
export function normalize(name) {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // combining accent marks left by NFKD
    .replace(/\s+-\s+(single|ep)\s*$/, '')
    .replace(/\s*[([][^)\]]*[)\]]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Whether an iTunes result is the album we searched for. */
function matches(result, artist, album) {
  const wantArtist = normalize(artist);
  const wantAlbum = normalize(album);
  const gotArtist = normalize(result.artistName ?? '');
  const gotAlbum = normalize(result.collectionName ?? '');
  if (!wantAlbum || !gotAlbum) return false;

  // Credits differ between services ("A & B" vs "A"), so one name containing the other is enough.
  const artistOk = gotArtist.includes(wantArtist) || wantArtist.includes(gotArtist);
  const albumOk = gotAlbum === wantAlbum;
  return artistOk && albumOk;
}

/**
 * The artwork URL for `album` by `artist`, or null if iTunes has no confident match.
 * Lookups never throw (other than on abort): a failed search just means no cover.
 */
export async function findItunesCover(artist, album, signal) {
  const url = new URL(SEARCH_URL);
  url.searchParams.set('term', `${artist} ${album}`);
  url.searchParams.set('media', 'music');
  url.searchParams.set('entity', 'album');
  url.searchParams.set('limit', RESULT_LIMIT);

  try {
    const response = await fetch(url, { signal });
    if (!response.ok) return null; // 403 when rate limited (roughly 20 searches a minute)
    const { results = [] } = await response.json();
    const match = results.find((result) => matches(result, artist, album));
    return match?.artworkUrl100?.replace(/\d+x\d+bb/, ARTWORK_SIZE) ?? null;
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    return null;
  }
}
