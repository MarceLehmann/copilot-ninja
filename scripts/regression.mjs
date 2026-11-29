import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const lesen = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const datei = rel => fs.statSync(path.join(ROOT, rel), { throwIfNoEntry: false })?.isFile();
const ausgeschlossen = new Set(['node_modules', '.git', 'reviews', 'templates']);
const sprachen = new Set(['de', 'fr', 'it', 'en', 'x-default']);
const befunde = new Map();

function melde(kategorie, ort, grund) {
  if (!befunde.has(kategorie)) befunde.set(kategorie, new Set());
  befunde.get(kategorie).add(`${ort}: ${grund}`);
}

function basisUrl() {
  let wert;
  if (datei('CNAME')) wert = lesen('CNAME').trim();
  else if (datei('site.config.json')) {
    const config = JSON.parse(lesen('site.config.json'));
    wert = config.domain ?? config.baseUrl ?? config.base_url ?? config.BASE_URL ?? config.url;
  }
  if (!wert) throw new Error('Keine Domain in CNAME oder site.config.json');
  const url = new URL(/^https?:\/\//i.test(wert) ? wert : `https://${wert}`);
  return new URL('/', url);
}

function* htmlDateien(ordner = '') {
  for (const eintrag of fs.readdirSync(path.join(ROOT, ordner), { withFileTypes: true })) {
    const rel = path.posix.join(ordner, eintrag.name);
    if (eintrag.isDirectory() && !ausgeschlossen.has(eintrag.name)) yield* htmlDateien(rel);
    if (eintrag.isFile() && /\.html$/i.test(rel)) yield rel;
  }
}

const zeichen = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', ndash: '\u2013', mdash: '\u2014', szlig: '\u00df' };
function dekodiere(text) {
  return text.replace(/&(\w+|#\d+|#[xX][\da-fA-F]+);/g, (ganz, name) => {
    if (!name.startsWith('#')) return Object.hasOwn(zeichen, name) ? zeichen[name] : ganz;
    const code = Number(name.slice(1).replace(/^x/i, '0x'));
    if (code === 150 || code === 151) return code === 150 ? zeichen.ndash : zeichen.mdash;
    return code <= 0x10ffff ? String.fromCodePoint(code) : ganz;
  });
}

function attribute(text) {
  const werte = Object.create(null);
  for (const [, name, doppelt, einfach, unzitiert] of text.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
    werte[name.toLowerCase()] = dekodiere(doppelt ?? einfach ?? unzitiert ?? '');
  }
  return werte;
}

const leer = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));
const assetEndung = /\.(?:apng|avif|bmp|gif|ico|jpe?g|png|svg|tiff?|webp|css|[cm]?js)(?:[?#]|$)/i;
function istRessource(name, feld, ref, rel, attr) {
  if ((feld === 'src' && ['img', 'script'].includes(name)) || (feld === 'href' && name === 'image')) return true;
  if (name === 'link' && (rel.some(wert => ['stylesheet', 'icon', 'modulepreload'].includes(wert)) || (rel.includes('preload') && ['style', 'script', 'image'].includes(attr.as)))) return true;
  return assetEndung.test(ref);
}

function seitenDaten(html) {
  const daten = { title: 0, h1: 0, canonical: [], alternativen: [], ressourcen: [], text: '', fuss: '' };
  const stapel = [{ name: '', sichtbar: true }];
  const tokens = /<!--[\s\S]*?(?:-->|$)|<![^>]*>|<(\/?)([a-z][\w:-]*)((?:[^"'<>]|"[^"]*"|'[^']*')*)>|[^<]+|</gi;
  for (let treffer; (treffer = tokens.exec(html));) {
    const [inhalt, schluss, tag, rest] = treffer;
    const eltern = stapel.at(-1);
    if (!tag) {
      if (eltern.sichtbar && !inhalt.startsWith('<!')) {
        const text = dekodiere(inhalt);
        daten.text += text;
        if (eltern.fuss) daten.fuss += text;
      }
      continue;
    }
    const name = tag.toLowerCase();
    if (schluss) {
      const index = stapel.map(element => element.name).lastIndexOf(name);
      if (index > 0) stapel.length = index;
      continue;
    }
    const attr = attribute(rest);
    const vorlage = eltern.vorlage || name === 'template';
    const svg = eltern.svg || name === 'svg';
    const rel = (attr.rel ?? '').toLowerCase().split(/\s+/);
    if (!vorlage) {
      if (name === 'html') daten.sprache = attr.lang?.toLowerCase().split('-')[0];
      if (name === 'meta' && attr['http-equiv']?.toLowerCase() === 'refresh') daten.umleitung = true;
      if (name === 'meta' && attr.name?.toLowerCase() === 'robots' && /(?:^|[,\s])(?:noindex|none)(?:$|[,\s])/i.test(attr.content)) daten.noindex = true;
      if (name === 'title' && !svg) daten.title++;
      if (name === 'h1') daten.h1++;
      if (name === 'link' && rel.includes('canonical')) daten.canonical.push(attr.href);
      if (name === 'link' && rel.includes('alternate') && 'hreflang' in attr) daten.alternativen.push([attr.hreflang.toLowerCase(), attr.href]);
    }
    for (const feld of ['src', 'href']) {
      if (feld in attr && istRessource(name, feld, attr[feld], rel, attr)) daten.ressourcen.push(attr[feld]);
    }
    if (name === 'script' || name === 'style') {
      const ende = new RegExp(`</${name}\\s*>`, 'ig');
      ende.lastIndex = tokens.lastIndex;
      tokens.lastIndex = ende.exec(html) ? ende.lastIndex : html.length;
    } else if (!leer.has(name) && !(svg && rest.endsWith('/'))) {
      stapel.push({ name, vorlage, svg, fuss: eltern.fuss || name === 'footer', sichtbar: eltern.sichtbar && !vorlage && name !== 'head' && !('hidden' in attr) });
    }
  }
  return daten;
}

function adresse(ref, basis) {
  if (!ref?.trim()) return null;
  try { return new URL(ref, basis); } catch { return null; }
}

function lokalerPfad(url, basis, mitIndex = true) {
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.host !== basis.host) return null;
  let teile;
  try { teile = url.pathname.slice(1).split('/').map(decodeURIComponent); } catch { return null; }
  if (teile.some(teil => teil === '..' || /[\\/:\0]/.test(teil))) return null;
  let rel = teile.join('/');
  if (mitIndex && (!rel || rel.endsWith('/') || fs.statSync(path.join(ROOT, rel), { throwIfNoEntry: false })?.isDirectory())) rel = path.posix.join(rel, 'index.html');
  return rel;
}

function pruefeSeite(rel, seite, basis) {
  const ist404 = path.posix.basename(rel) === '404.html';
  for (const tag of ['title', 'h1']) {
    if (seite[tag] !== 1 && !(ist404 && seite[tag] === 0)) melde('Seitentitel und Überschrift', rel, `<${tag}>: ${seite[tag]} gefunden, ${ist404 ? 'höchstens 1 erlaubt' : '1 erwartet'}`);
  }
  if (!seite.noindex && !seite.canonical.length) melde('Canonical', rel, 'Canonical fehlt');
  for (const ref of seite.canonical) {
    const url = adresse(ref);
    if (!url || !/^https?:\/\//i.test(ref) || url.host !== basis.host) melde('Canonical', rel, `keine absolute Adresse auf ${basis.host}: ${ref || '(leer)'}`);
  }
  if (/[\u2013\u2014]/.test(seite.text)) melde('Sichtbarer Text', rel, 'Gedankenstrich');
  if (/[\u00df\u1e9e]/.test(seite.text)) melde('Sichtbarer Text', rel, 'Eszett');
  if (!/Microsoft/i.test(seite.fuss)) melde('Fusszeile', rel, 'Microsoft-Hinweis fehlt');
  const seitenUrl = new URL('/' + rel.split('/').map(encodeURIComponent).join('/'), basis);
  for (const ref of new Set(seite.ressourcen)) {
    const url = adresse(ref, seitenUrl);
    if (url && (!['http:', 'https:'].includes(url.protocol) || url.host !== basis.host)) continue;
    const ziel = lokalerPfad(url, basis, false);
    if (!ziel || !datei(ziel)) melde('Ressourcen', rel, `Datei fehlt: ${ref || '(leer)'}`);
  }
  seite.ziele = seite.alternativen.map(([sprache, ref]) => ({ sprache, ref, ziel: lokalerPfad(adresse(ref, seitenUrl), basis) }));
}

function pruefeSprachen(seiten) {
  for (const [rel, seite] of seiten) {
    if (seite.ziele.length && !seite.ziele.some(link => link.sprache === 'x-default')) melde('Hreflang', rel, 'x-default fehlt');
    for (const { sprache, ref, ziel } of seite.ziele) {
      if (!sprachen.has(sprache)) melde('Hreflang', rel, `unzulässiger Sprachcode: ${sprache || '(leer)'}`);
      const andere = seiten.get(ziel);
      if (!andere) melde('Hreflang', rel, `keine Zielseite für ${sprache}: ${ref || '(leer)'}`);
      else if (!andere.ziele.some(link => link.ziel === rel && (!seite.sprache || link.sprache === seite.sprache))) melde('Hreflang', rel, `Rückverweis fehlt in ${ziel}`);
    }
  }
}

function sitemapAdressen(xml, basis, kategorie) {
  const inhalt = xml.replace(/<!--[\s\S]*?-->/g, '');
  const orte = [...inhalt.matchAll(/<loc\s*>([^<]*)<\/loc\s*>/gi)].map(treffer => dekodiere(treffer[1].trim()));
  const ziele = [...inhalt.matchAll(/<xhtml:link\b([^>]+)>/gi)].map(treffer => attribute(treffer[1]).href);
  if (!orte.length) melde(kategorie, 'sitemap.xml', 'keine URL-Einträge');
  const urls = new Map();
  for (const ref of new Set([...orte, ...ziele])) {
    const url = adresse(ref);
    const rel = lokalerPfad(url, basis);
    if (!rel) melde(kategorie, 'sitemap.xml', `ungültige oder fremde URL: ${ref || '(leer)'}`);
    else urls.set(ref, rel);
  }
  return { urls, gelistet: new Set(orte.map(ref => urls.get(ref))) };
}

async function abrufen(url, inhalt = false) {
  const antwort = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
  if (inhalt && antwort.status === 200) return antwort.text();
  await antwort.body?.cancel();
  if (antwort.status !== 200) throw new Error(`HTTP ${antwort.status}`);
}

async function pruefeLive(basis) {
  const sitemap = new URL('sitemap.xml', basis).href;
  let xml;
  try { xml = await abrufen(sitemap, true); } catch (fehler) { melde('Live', sitemap, fehler.message); return; }
  const { urls } = sitemapAdressen(xml, basis, 'Live');
  const aktiv = new Set();
  for (const url of urls.keys()) {
    if (aktiv.size >= 4) await Promise.race(aktiv);
    await pause(150);
    const anfrage = abrufen(url).catch(fehler => melde('Live', url, fehler.message)).finally(() => aktiv.delete(anfrage));
    aktiv.add(anfrage);
  }
  await Promise.all(aktiv);
}

async function pruefen() {
  const basis = basisUrl();
  const seiten = new Map();
  let stubs = 0;
  for (const rel of htmlDateien()) {
    const seite = seitenDaten(lesen(rel));
    if (seite.umleitung) { stubs++; continue; }
    pruefeSeite(rel, seite, basis);
    seiten.set(rel, { sprache: seite.sprache, ziele: seite.ziele, noindex: seite.noindex });
  }
  pruefeSprachen(seiten);
  if (datei('sitemap.xml')) {
    const { urls, gelistet } = sitemapAdressen(lesen('sitemap.xml'), basis, 'Sitemap');
    for (const [url, ziel] of urls) if (!datei(ziel)) melde('Sitemap', 'sitemap.xml', `Datei fehlt: ${url}`);
    for (const [rel, seite] of seiten) if (!seite.noindex && !gelistet.has(rel)) melde('Sitemap', rel, 'indexierbar, aber nicht in der Sitemap');
  } else melde('Sitemap', 'sitemap.xml', 'Datei fehlt');
  if (!datei('llms.txt')) melde('Crawler-Dateien', 'llms.txt', 'Datei fehlt');
  if (!datei('robots.txt')) melde('Crawler-Dateien', 'robots.txt', 'Datei fehlt');
  else {
    const eintraege = lesen('robots.txt').matchAll(/^[ \t]*Sitemap[ \t]*:[ \t]*([^\s#]+)[ \t]*(?:#.*)?\r?$/gim);
    const erwartet = new URL('sitemap.xml', basis).href;
    if (![...eintraege].some(treffer => adresse(treffer[1])?.href === erwartet)) melde('Crawler-Dateien', 'robots.txt', 'Verweis auf sitemap.xml fehlt');
  }
  console.log(`${seiten.size} Seiten geprüft, ${stubs} Weiterleitungen übersprungen.`);
  if (process.argv.includes('--live')) await pruefeLive(basis);
}

try { await pruefen(); } catch (fehler) { melde('Ausführung', 'Regressionstest', fehler.message); }
for (const [kategorie, liste] of befunde) {
  console.log(`${kategorie} (${liste.size}):`);
  for (const eintrag of [...liste].sort()) console.log(`  ${eintrag}`);
}
process.exitCode = befunde.size ? 1 : 0;
if (!befunde.size) console.log('Keine Befunde.');
