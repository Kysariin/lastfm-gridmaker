/**
 * Grid renderer.
 *
 * Draws ranked albums onto a canvas in reading order (rank 1 top-left), with
 * optional captions. The canvas is drawn at full export size and scaled down
 * by CSS for display, so the downloaded PNG is the same image shown on screen.
 */

/** Pixel size of one cover in the exported image. 300px is Last.fm's standard large size. */
export const TILE = 300;

const FONT_FAMILY = '"IBM Plex Sans", system-ui, sans-serif';
const font = (weight, size) => ({ css: `${weight} ${size}px ${FONT_FAMILY}`, size });

/** Colours from the site palette (see css/style.css). */
const COLORS = {
  background: '#100f16',
  tile: '#17161f',
  ink: '#e6e4ee',
  muted: '#8e8aa0',
  caption: '#ffffff',
  outline: 'rgba(0, 0, 0, 0.85)',
};

const CAPTION_PADDING = 12;
const LINE_HEIGHT = 1.25;

/** Covers already requested, keyed by URL, so redraws never refetch an image. */
const imageCache = new Map();

/**
 * Load a cover image, resolving null if it fails.
 *
 * `crossOrigin = 'anonymous'` matters: drawing a cross-origin image without CORS
 * "taints" the canvas, after which toBlob() throws and the grid can't be downloaded.
 * Last.fm's image CDN sends the CORS headers, so requesting it this way keeps the
 * canvas exportable.
 */
function loadImage(url) {
  if (!url) return Promise.resolve(null);
  if (!imageCache.has(url)) {
    const loaded = new Promise((resolve) => {
      const image = new Image();
      image.crossOrigin = 'anonymous';
      image.onload = () => resolve(image);
      image.onerror = () => resolve(null);
      image.src = url;
    });
    imageCache.set(url, loaded);
  }
  return imageCache.get(url);
}

/** Shorten `line` until it fits `maxWidth` with a trailing ellipsis. */
function truncate(ctx, line, maxWidth) {
  if (ctx.measureText(line).width <= maxWidth) return line;
  let cut = line.replace(/…$/, '');
  while (cut && ctx.measureText(`${cut}…`).width > maxWidth) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}…`;
}

/**
 * Word-wrap `text` to lines no wider than `maxWidth` using the context's current font.
 * Text beyond `maxLines` is cut and the last line ends in an ellipsis.
 */
function wrap(ctx, text, maxWidth, maxLines) {
  const lines = [];
  let line = '';
  for (const word of text.split(/\s+/)) {
    const candidate = line ? `${line} ${word}` : word;
    if (!line || ctx.measureText(candidate).width <= maxWidth) {
      line = candidate;
    } else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);

  if (lines.length > maxLines) {
    lines.length = maxLines;
    lines[maxLines - 1] += '…';
  }
  return lines.map((l) => truncate(ctx, l, maxWidth));
}

/**
 * A tile for an album with no artwork. When captions are on they already name
 * the album, so the tile stays plain; otherwise the album and artist are centred on it.
 */
function drawMissingCover(ctx, x, y, album, captioned) {
  ctx.fillStyle = COLORS.tile;
  ctx.fillRect(x, y, TILE, TILE);
  if (captioned) return;

  const maxWidth = TILE - 40;
  const gap = 12;
  const blocks = [
    { text: album.album, font: font(500, 26), color: COLORS.ink, maxLines: 3 },
    { text: album.artist, font: font(400, 20), color: COLORS.muted, maxLines: 2 },
  ];
  for (const block of blocks) {
    ctx.font = block.font.css;
    block.lines = wrap(ctx, block.text, maxWidth, block.maxLines);
  }

  const lineHeight = (block) => block.font.size * LINE_HEIGHT;
  const height = blocks.reduce((sum, b) => sum + b.lines.length * lineHeight(b), gap);

  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  let cursor = y + (TILE - height) / 2;
  for (const block of blocks) {
    ctx.font = block.font.css;
    ctx.fillStyle = block.color;
    for (const line of block.lines) {
      ctx.fillText(line, x + TILE / 2, cursor);
      cursor += lineHeight(block);
    }
    cursor += gap;
  }
}

/** The caption lines a tile should carry, given the display options. */
function captionLines(album, rank, opts) {
  const lines = [];
  if (opts.showRank) lines.push({ text: `#${rank}`, font: font(500, 22) });
  if (opts.names === 'album' || opts.names === 'both') {
    lines.push({ text: album.album, font: font(500, 20), maxLines: 2 });
  }
  if (opts.names === 'artist') {
    lines.push({ text: album.artist, font: font(500, 20), maxLines: 2 });
  } else if (opts.names === 'both') {
    lines.push({ text: album.artist, font: font(400, 18) });
  }
  if (opts.showPlays) {
    lines.push({ text: `${album.plays} play${album.plays === 1 ? '' : 's'}`, font: font(400, 16) });
  }
  return lines;
}

/**
 * Captions sit in the tile's bottom-left corner. There is no shaded band behind
 * them; white text with a dark outline stays readable on light and dark covers alike.
 */
function drawCaption(ctx, x, y, album, rank, opts) {
  const maxWidth = TILE - CAPTION_PADDING * 2;

  // Wrap everything first: the block is bottom-aligned, so its height must be known.
  const laidOut = [];
  for (const line of captionLines(album, rank, opts)) {
    ctx.font = line.font.css;
    for (const text of wrap(ctx, line.text, maxWidth, line.maxLines ?? 1)) {
      laidOut.push({ text, font: line.font });
    }
  }
  if (!laidOut.length) return;

  const height = laidOut.reduce((sum, l) => sum + l.font.size * LINE_HEIGHT, 0);

  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.lineJoin = 'round';
  ctx.lineWidth = 5;
  ctx.strokeStyle = COLORS.outline;
  ctx.fillStyle = COLORS.caption;

  let cursor = y + TILE - CAPTION_PADDING - height;
  for (const line of laidOut) {
    ctx.font = line.font.css;
    // Stroke first so the fill sits on top and the outline only shows around the letters.
    ctx.strokeText(line.text, x + CAPTION_PADDING, cursor);
    ctx.fillText(line.text, x + CAPTION_PADDING, cursor);
    cursor += line.font.size * LINE_HEIGHT;
  }
}

/**
 * Draw the grid and return the albums placed on it, in order.
 *
 * Covers load in parallel before anything is drawn, so the canvas is painted in
 * one pass. If `isStale()` turns true while they load (the user changed an option
 * mid-render), the draw is abandoned and null is returned.
 *
 * @param {HTMLCanvasElement} canvas
 * @param {Array} albums  ranked albums from rankAlbums()
 * @param {{cols: number, rows: number, names: 'none'|'artist'|'album'|'both',
 *          showPlays: boolean, showRank: boolean, skipNoCover: boolean}} opts
 * @param {() => boolean} [isStale]
 */
export async function renderGrid(canvas, albums, opts, isStale = () => false) {
  const { cols, rows } = opts;
  const candidates = opts.skipNoCover ? albums.filter((album) => album.image) : albums;
  const placed = candidates.slice(0, cols * rows);

  const images = await Promise.all(placed.map((album) => loadImage(album.image)));
  // Canvas text does not wait for webfonts; without this the first draw can use the fallback font.
  await Promise.all([font(400, 20), font(500, 20)].map((f) => document.fonts.load(f.css).catch(() => {})));
  if (isStale()) return null;

  canvas.width = cols * TILE;
  canvas.height = rows * TILE;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = COLORS.background;
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  placed.forEach((album, i) => {
    const x = (i % cols) * TILE;
    const y = Math.floor(i / cols) * TILE;
    if (images[i]) ctx.drawImage(images[i], x, y, TILE, TILE);
    else drawMissingCover(ctx, x, y, album, opts.names !== 'none');
    drawCaption(ctx, x, y, album, i + 1, opts);
  });

  return placed;
}

/**
 * A copy of the grid with a title band above it: the month on the left in the
 * display serif, the username on the right in mono capitals, matching the page.
 *
 * The band scales with the grid's width so it reads the same at any size, and
 * both texts shrink together if a narrow grid can't fit them side by side.
 */
export async function addTitleBand(gridCanvas, title, user) {
  const width = gridCanvas.width;
  const band = Math.round(Math.max(TILE * 0.5, width * 0.06));
  const pad = Math.round(band * 0.3);

  let titleSize = band * 0.46;
  let userSize = band * 0.15;
  const titleFont = (size) => `300 ${size}px "Cormorant Garamond", Garamond, serif`;
  const userFont = (size) => `400 ${size}px "IBM Plex Mono", ui-monospace, monospace`;
  await Promise.all(
    [titleFont(40), userFont(20)].map((f) => document.fonts.load(f).catch(() => {})),
  );

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = gridCanvas.height + band;
  const ctx = canvas.getContext('2d');

  // Mono labels on the page are letter-spaced uppercase; canvas supports the same spacing.
  const label = user.toUpperCase();
  const measure = () => {
    ctx.font = titleFont(titleSize);
    const titleWidth = ctx.measureText(title).width;
    ctx.font = userFont(userSize);
    ctx.letterSpacing = `${userSize * 0.18}px`;
    const userWidth = ctx.measureText(label).width;
    ctx.letterSpacing = '0px';
    return titleWidth + pad + userWidth;
  };
  while (measure() > width - pad * 2 && titleSize > 8) {
    titleSize *= 0.92;
    userSize *= 0.92;
  }

  ctx.fillStyle = COLORS.background;
  ctx.fillRect(0, 0, width, canvas.height);
  ctx.drawImage(gridCanvas, 0, band);

  // Both texts share a baseline a little above the band's lower edge.
  const baseline = band - pad * 0.9;
  ctx.textBaseline = 'alphabetic';

  ctx.font = titleFont(titleSize);
  ctx.fillStyle = COLORS.ink;
  ctx.textAlign = 'left';
  ctx.fillText(title, pad, baseline);

  ctx.font = userFont(userSize);
  ctx.letterSpacing = `${userSize * 0.18}px`;
  ctx.fillStyle = COLORS.muted;
  ctx.textAlign = 'right';
  // Letter spacing also follows the last letter; shift right by one gap so the text ends at the padding.
  ctx.fillText(label, width - pad + userSize * 0.18, baseline);
  ctx.letterSpacing = '0px';

  return canvas;
}
