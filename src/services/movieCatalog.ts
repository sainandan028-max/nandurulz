/**
 * Movie catalog service
 * Orchestrates loading movies exclusively from the Google Drive folder
 * and applies local metadata overrides (like custom titles).
 */
import type { Movie, SortMode } from '../types/movie';
import { listDriveFolderVideos } from './drive';
import { getMetadataOverride } from './metadata';

const CACHE_KEY = 'familyMovies_catalogCache';
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

interface CachedCatalog {
  movies: Movie[];
  timestamp: number;
}

function getCachedCatalog(): Movie[] | null {
  try {
    const cached = localStorage.getItem(CACHE_KEY);
    if (!cached) return null;

    const data: CachedCatalog = JSON.parse(cached);
    if (Date.now() - data.timestamp < CACHE_TTL) {
      return data.movies;
    }
  } catch {
    // Cache corrupted, ignore
  }
  return null;
}

function setCachedCatalog(movies: Movie[]): void {
  try {
    const data: CachedCatalog = { movies, timestamp: Date.now() };
    localStorage.setItem(CACHE_KEY, JSON.stringify(data));
  } catch {
    // localStorage full or disabled
  }
}

export function clearCatalogCache(): void {
  try {
    localStorage.removeItem(CACHE_KEY);
  } catch {
    // Ignore
  }
}

/**
 * Clean up filenames by removing common patterns and extensions to create a better default title.
 */
function cleanFilenameAsTitle(filename: string): string {
  let title = filename;
  
  // Remove file extension
  title = title.replace(/\.[^/.]+$/, '');
  
  // Replace dots, underscores with spaces
  title = title.replace(/[._]/g, ' ');
  
  // Try to remove common resolution/release tags (e.g., 1080p, 720p, bluray, x264, WEBRip)
  title = title.replace(/\b(1080p|720p|4k|2160p|bluray|x264|x265|hevc|webrip|web-dl|hdrip|brrip|dvdrip)\b/gi, '');
  
  // Try to extract year if present (e.g., Avatar 2009 -> Avatar)
  // We'll leave the year in the title for now unless we do more complex parsing, 
  // but let's clean up any trailing empty brackets/parentheses caused by the above
  title = title.replace(/\[\s*\]|\(\s*\)/g, '');
  
  // Clean up extra spaces
  return title.trim().replace(/\s+/g, ' ');
}

import appConfig from '../config/appConfig';

// Bump this version whenever TMDB search logic changes to auto-clear old wrong posters
const TMDB_POSTER_VERSION = 2;
const POSTER_FETCH_TIMEOUT_MS = 6000;
const POSTER_CONCURRENCY = 4;

// Track in-flight poster fetch so concurrent loadMovies calls don't duplicate work
let activePosterFetchPromise: Promise<void> | null = null;

// Auto-clear stale TMDB posters when our search logic improves
function autoMigrateTmdbPosters() {
  const storedVersion = parseInt(localStorage.getItem('tmdb_poster_version') || '0');
  if (storedVersion < TMDB_POSTER_VERSION) {
    console.log(`[TMDB] Poster logic upgraded (v${storedVersion} → v${TMDB_POSTER_VERSION}). Re-fetching all posters...`);
    // Clear only posterUrl from overrides, keep user's custom titles/categories
    try {
      const all = JSON.parse(localStorage.getItem('familyMovies_metadataOverrides') || '{}');
      for (const id of Object.keys(all)) {
        if (all[id].posterUrl) {
          delete all[id].posterUrl;
        }
      }
      localStorage.setItem('familyMovies_metadataOverrides', JSON.stringify(all));
    } catch { /* ignore */ }
    clearCatalogCache();
    localStorage.setItem('tmdb_poster_version', String(TMDB_POSTER_VERSION));
  }
}

// Run migration on load
autoMigrateTmdbPosters();

async function fetchJsonWithTimeout(url: string, timeoutMs = POSTER_FETCH_TIMEOUT_MS): Promise<any | null> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function parseSearchTitleAndYear(title: string): { cleanQuery: string; year: string | null } {
  // Extract year from "(2025)" or standalone 4-digit year like "Movie 2025 Telugu"
  const parenYearMatch = title.match(/\((\d{4})\)/);
  const trailingYearMatch = title.match(/\b(19\d{2}|20\d{2})\b/);
  const year = parenYearMatch ? parenYearMatch[1] : trailingYearMatch ? trailingYearMatch[1] : null;

  // 1. Remove anything in parentheses or brackets
  let cleanQuery = title.replace(/\(.*?\)/g, '').replace(/\[.*?\]/g, '');
  // 2. Remove standalone 4-digit year if there is other title text around it
  if (year) {
    const withoutYear = cleanQuery.replace(new RegExp(`\\b${year}\\b`, 'g'), '').trim();
    if (withoutYear.length > 0) {
      cleanQuery = withoutYear;
    }
  }
  // 3. Remove language & common release tags
  cleanQuery = cleanQuery.replace(
    /\b(telugu|tamil|hindi|malayalam|kannada|english|bengali|marathi|gujarati|punjabi|dubbed|uncut|extended|remastered)\b/gi,
    ''
  );
  // 4. Remove splitters and trim
  cleanQuery = cleanQuery.split('-')[0].trim();
  // 5. Remove extra spaces
  cleanQuery = cleanQuery.replace(/\s+/g, ' ').trim();

  return { cleanQuery: cleanQuery || title.trim(), year };
}

async function searchTmdbEndpoint(baseUrl: string, cleanQuery: string, year: string | null): Promise<string | null> {
  if (!appConfig.tmdbApiKey) return null;

  const baseParams = `api_key=${appConfig.tmdbApiKey}&query=${encodeURIComponent(cleanQuery)}&page=1`;
  let data = await fetchJsonWithTimeout(`${baseUrl}/3/search/movie?${baseParams}${year ? `&year=${year}` : ''}`);

  // If no results with year filter (or request failed), retry without year if we got an empty results array
  if (data && (!data.results || data.results.length === 0) && year) {
    data = await fetchJsonWithTimeout(`${baseUrl}/3/search/movie?${baseParams}`);
  }

  if (data?.results && data.results.length > 0) {
    const withPoster = data.results.find((r: any) => r.poster_path);
    if (withPoster?.poster_path) {
      return `https://image.tmdb.org/t/p/w600_and_h900_bestv2${withPoster.poster_path}`;
    }
  }

  return null;
}

async function fetchItunesPoster(cleanQuery: string): Promise<string | null> {
  const data = await fetchJsonWithTimeout(
    `https://itunes.apple.com/search?term=${encodeURIComponent(cleanQuery)}&media=movie&limit=5`
  );
  const artwork = data?.results?.find((r: any) => r.artworkUrl100)?.artworkUrl100;
  if (typeof artwork === 'string' && artwork.length > 0) {
    return artwork.replace('100x100bb', '600x900bb');
  }
  return null;
}

async function fetchTmdbPoster(title: string): Promise<string | null> {
  const { cleanQuery, year } = parseSearchTitleAndYear(title);
  if (!cleanQuery) return null;

  // Try api.tmdb.org first (CloudFront — works reliably even when api.themoviedb.org is ISP-blocked)
  if (appConfig.tmdbApiKey) {
    const tmdbMirrorPoster = await searchTmdbEndpoint('https://api.tmdb.org', cleanQuery, year);
    if (tmdbMirrorPoster) return tmdbMirrorPoster;

    const tmdbPrimaryPoster = await searchTmdbEndpoint('https://api.themoviedb.org', cleanQuery, year);
    if (tmdbPrimaryPoster) return tmdbPrimaryPoster;
  }

  // Fallback to iTunes Search API if TMDB returned nothing or was blocked on this network
  return await fetchItunesPoster(cleanQuery);
}

function applyOverridesToMovies(movies: Movie[]): Movie[] {
  return movies.map((m) => {
    const override = getMetadataOverride(m.id);
    if (!override) return m;
    return {
      ...m,
      title: override.title || m.title,
      posterUrl: override.posterUrl || m.posterUrl || m.thumbnailLink || '',
      description: override.description ?? m.description,
      year: override.year ?? m.year,
      category: override.category || m.category,
    };
  });
}

export async function loadMovies(forceRefresh = false): Promise<Movie[]> {
  if (!forceRefresh) {
    const cached = getCachedCatalog();
    if (cached) {
      const hydrated = applyOverridesToMovies(cached);
      const needsPosters = hydrated.some(m => {
        const override = getMetadataOverride(m.id);
        return !override?.posterUrl;
      });
      if (needsPosters) {
        fetchMissingPosters(hydrated);
      }
      return hydrated;
    }
  }

  // Always use Drive API to list files directly
  const driveFiles = await listDriveFolderVideos();

  const movies = driveFiles.map((file, index): Movie => {
    const defaultTitle = cleanFilenameAsTitle(file.name);
    const override = getMetadataOverride(file.id);

    return {
      id: file.id,
      title: override?.title || defaultTitle,
      driveFileId: file.id,
      driveUrl: file.webViewLink || `https://drive.google.com/file/d/${file.id}/view`,
      posterUrl: override?.posterUrl || file.thumbnailLink || '',
      description: override?.description || '',
      year: override?.year || '',
      category: override?.category || 'Uncategorized',
      visible: true,
      sortOrder: index + 1,
      mimeType: file.mimeType,
      modifiedTime: file.modifiedTime,
      size: file.size,
      thumbnailLink: file.thumbnailLink,
      resourceKey: file.resourceKey,
      webViewLink: file.webViewLink,
    };
  });

  setCachedCatalog(movies);

  // Fetch posters in background for movies that don't have a saved poster override yet
  fetchMissingPosters(movies);
  return movies;
}

function fetchMissingPosters(movies: Movie[]): Promise<void> {
  if (activePosterFetchPromise) {
    return activePosterFetchPromise;
  }

  const missing = movies.filter((m) => !getMetadataOverride(m.id)?.posterUrl);
  if (missing.length === 0) {
    return Promise.resolve();
  }

  activePosterFetchPromise = (async () => {
    let updated = false;
    const queue = [...missing];

    const worker = async () => {
      while (queue.length > 0) {
        const movie = queue.shift();
        if (!movie) break;

        // Re-check in case it was updated concurrently
        if (getMetadataOverride(movie.id)?.posterUrl) continue;

        const posterUrl = await fetchTmdbPoster(movie.title);
        if (posterUrl) {
          try {
            const all = JSON.parse(localStorage.getItem('familyMovies_metadataOverrides') || '{}');
            all[movie.id] = { ...all[movie.id], posterUrl };
            localStorage.setItem('familyMovies_metadataOverrides', JSON.stringify(all));
            updated = true;
          } catch {
            // Ignore localStorage quota/write errors
          }
        }
      }
    };

    const workers = Array.from(
      { length: Math.min(POSTER_CONCURRENCY, missing.length) },
      () => worker()
    );
    await Promise.all(workers);

    if (updated) {
      // Update cached catalog in-place so UI reloads instantly without extra Drive API calls
      const cached = getCachedCatalog();
      if (cached) {
        setCachedCatalog(applyOverridesToMovies(cached));
      } else {
        clearCatalogCache();
      }
      window.dispatchEvent(new CustomEvent('posters-updated'));
    }
  })().finally(() => {
    activePosterFetchPromise = null;
  });

  return activePosterFetchPromise;
}

export function sortMovies(movies: Movie[], mode: SortMode): Movie[] {
  const sorted = [...movies];

  switch (mode) {
    case 'alphabetical':
      sorted.sort((a, b) => a.title.localeCompare(b.title));
      break;
    case 'recent':
      sorted.sort((a, b) => {
        const aTime = a.modifiedTime ? new Date(a.modifiedTime).getTime() : 0;
        const bTime = b.modifiedTime ? new Date(b.modifiedTime).getTime() : 0;
        return bTime - aTime; // newest first
      });
      break;
    case 'custom':
    default:
      sorted.sort((a, b) => a.sortOrder - b.sortOrder);
      break;
  }

  return sorted;
}

export function getCategories(movies: Movie[]): string[] {
  const cats = new Set<string>();
  movies.forEach((m) => {
    if (m.category && m.category !== 'Uncategorized') cats.add(m.category);
  });
  return ['All Movies', ...Array.from(cats).sort()];
}

export function filterByCategory(movies: Movie[], category: string): Movie[] {
  if (category === 'All Movies') return movies;
  return movies.filter((m) => m.category === category);
}

export function searchMovies(movies: Movie[], query: string): Movie[] {
  if (!query.trim()) return movies;
  const q = query.toLowerCase().trim();
  return movies.filter(
    (m) =>
      m.title.toLowerCase().includes(q) ||
      (m.year && m.year.toLowerCase().includes(q)) ||
      (m.category && m.category.toLowerCase().includes(q)) ||
      (m.description && m.description.toLowerCase().includes(q))
  );
}
