// Planwerk – Handy-Benachrichtigungen bei Entfall / Eigenarbeit in den eigenen Kursen.
//
// Läuft alle paar Minuten als GitHub Action (.github/workflows/notify.yml), weil
// Vercel-Funktionen keinen dauerhaften Timer haben. Ablauf:
//   1. Neue Anmeldungen aus dem ntfy-Anmelde-Topic lesen (die Website schickt dort
//      { topic, courses } hin, sobald man Benachrichtigungen einschaltet).
//   2. Stundenplan von der Planwerk-API holen.
//   3. Pro angemeldetem Handy: neue Entfälle/Eigenarbeiten der eigenen Kurse
//      per ntfy schicken und merken, was schon gemeldet wurde.
//
// Aufruf: node notify/check.mjs <state.json>   (Datei wird nur bei Änderungen neu geschrieben)
// Kein npm install nötig – nur Node 18+ (fetch).

import fs from 'fs';
import { pathToFileURL } from 'url';

export const NTFY = process.env.NTFY_SERVER || 'https://ntfy.sh';
export const REGISTER_TOPIC = process.env.NTFY_REGISTER_TOPIC || 'planwerk-anmeldung-w82kvz9p7uyi5dsh';
const SITE = process.env.PLANWERK_URL || 'https://planwerk-mu.vercel.app';
const DRY_RUN = process.env.DRY_RUN === '1';
const MAX_USERS = 50;
const TOPIC_RE = /^planwerk-[a-z0-9]{12,40}$/;

const PERIODS = { 800: 1, 850: 2, 955: 3, 1040: 4, 1145: 5, 1230: 6, 1330: 7, 1415: 8, 1500: 9, 1600: 10 };
const WEEKDAYS = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];

// ---------- gleiche Regeln wie in index.html ----------
const val = (l, g, k) => l[g]?.[0]?.[k] || '';
const txtOf = l => `${l.substText || ''} ${l.activityType || ''}`.toLowerCase();
const teacherOf = l => (val(l, 'te', 'name') || val(l, 'te', 'longname') || '-').split(' · ')[0].split(' ')[0];
const cleanSubject = n => (n || '').replace(/sozialwissenschaften|sozialwissensch\.|sozialwiss/gi, 'SoWi').replace(/bilingual/gi, 'bili');
const subjectOf = l => cleanSubject(val(l, 'su', 'longname') || val(l, 'su', 'name') || 'Unterricht');
export function isEigenarbeit(l) { const t = teacherOf(l), x = txtOf(l); return t === '---' || t === '' || t === '-' || x.includes('eigenarbeit') || x.includes('eva'); }
export function isEntfall(l) { return txtOf(l).includes('entfall') || l.code === 'cancelled'; }
export function isEvent(l) { const x = txtOf(l); return x.includes('veranstaltung') || x.includes('exkursion') || l.lstype === 'ls' || l.activityType === 'Event'; }
export function courseId(l) {
    const sg = String(l.sg || '');
    let raw = sg.includes('_') ? sg.slice(sg.indexOf('_') + 1) : sg;
    if (!raw) raw = val(l, 'su', 'name');
    return String(raw || '').toLowerCase().replace(/\s+/g, '');
}

// ---------- Hilfen ----------
const pad = n => String(n).padStart(2, '0');
const hhmm = t => { const s = String(t).padStart(4, '0'); return `${s.slice(0, 2)}:${s.slice(2)}`; };
const mins = t => Math.floor(Number(t) / 100) * 60 + (Number(t) % 100);
function lessonStart(l) { const d = String(l.date); return new Date(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), Math.floor(l.startTime / 100), l.startTime % 100); }
function ymd(date) { return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`; }

function dayLabel(dateNum, now) {
    const d = String(dateNum);
    const date = new Date(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8));
    const tomorrow = new Date(now); tomorrow.setDate(now.getDate() + 1);
    const short = `${WEEKDAYS[date.getDay()]}, ${d.slice(6, 8)}.${d.slice(4, 6)}.`;
    if (d === ymd(now)) return `Heute (${short})`;
    if (d === ymd(tomorrow)) return `Morgen (${short})`;
    return short;
}

function periodLabel(start, end) {
    const a = PERIODS[start];
    const b = Object.entries(PERIODS).filter(([s]) => +s < end).map(([, p]) => p).pop();
    if (!a) return `${hhmm(start)}–${hhmm(end)}`;
    const p = b && b > a ? `${a}.–${b}. Stunde` : `${a}. Stunde`;
    return `${p} (${hhmm(start)}–${hhmm(end)})`;
}

// Alle kommenden Sonderstunden (Entfall/Eigenarbeit) der angegebenen Kurse,
// pro Kurs/Tag zu Blöcken zusammengefasst (Doppelstunde = eine Nachricht).
export function upcomingChanges(lessons, courses, now) {
    const own = new Set(courses);
    const slots = new Map(); // date|start|course -> { lesson, types:Set }
    for (const l of lessons) {
        if (isEvent(l)) continue;
        const id = courseId(l);
        if (!own.has(id)) continue;
        const ent = isEntfall(l), eig = isEigenarbeit(l);
        if (!ent && !eig) continue;
        if (lessonStart(l) <= now) continue;
        const key = `${l.date}|${l.startTime}|${id}`;
        const slot = slots.get(key) || { lesson: l, id, types: new Set(), subst: new Set() };
        // Untis liefert oft "abgesagt" + eine Eigenarbeits-Stunde im selben Slot: Eigenarbeit gewinnt.
        slot.types.add(eig && !ent ? 'Eigenarbeit' : 'Entfall');
        if (l.substText) slot.subst.add(l.substText);
        slots.set(key, slot);
    }

    const items = [...slots.values()].map(s => ({
        id: s.id, date: s.lesson.date, start: Number(s.lesson.startTime), end: Number(s.lesson.endTime),
        type: s.types.has('Eigenarbeit') ? 'Eigenarbeit' : 'Entfall',
        subject: subjectOf(s.lesson), subst: [...s.subst].filter(t => !/^eigenarbeit$/i.test(t.trim())),
    })).sort((a, b) => a.date - b.date || a.start - b.start);

    const blocks = [];
    for (const it of items) {
        const prev = blocks[blocks.length - 1];
        if (prev && prev.id === it.id && prev.date === it.date && prev.type === it.type && mins(it.start) - mins(prev.end) <= 25) {
            prev.end = Math.max(prev.end, it.end);
            prev.keys.push(`${it.date}|${it.start}|${it.id}`);
            it.subst.forEach(t => prev.subst.includes(t) || prev.subst.push(t));
        } else {
            blocks.push({ ...it, keys: [`${it.date}|${it.start}|${it.id}`] });
        }
    }
    return blocks;
}

function message(block, now) {
    const when = `${dayLabel(block.date, now)}, ${periodLabel(block.start, block.end)}`;
    const extra = block.subst.length ? `\n${block.subst.join(' · ')}` : '';
    const isSoon = String(block.date) === ymd(now) || String(block.date) === ymd(new Date(now.getTime() + 864e5));
    return {
        title: `${block.type}: ${block.subject}`,
        message: when + extra,
        tags: [block.type === 'Entfall' ? 'x' : 'memo'],
        priority: isSoon ? 4 : 3,
    };
}

async function publish(topic, msg) {
    if (DRY_RUN) { console.log(`[dry-run] -> ${topic}: ${msg.title} | ${msg.message.replace(/\n/g, ' / ')}`); return; }
    const res = await fetch(NTFY, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic, click: SITE, ...msg }),
    });
    if (!res.ok) throw new Error(`ntfy ${res.status}: ${await res.text()}`);
}

// ---------- Anmeldungen lesen ----------
async function readRegistrations(state) {
    const since = state.regSince || 'all';
    const res = await fetch(`${NTFY}/${REGISTER_TOPIC}/json?poll=1&since=${encodeURIComponent(since)}`);
    if (!res.ok) throw new Error(`ntfy poll ${res.status}`);
    const events = (await res.text()).split('\n').filter(Boolean).map(l => JSON.parse(l))
        .filter(e => e.event === 'message').sort((a, b) => a.time - b.time);

    const changed = new Set();
    for (const e of events) {
        state.regSince = e.id;
        let reg;
        try { reg = JSON.parse(e.message); } catch { continue; }
        if (!reg || !TOPIC_RE.test(reg.topic || '')) continue;
        if (reg.enabled === false) {
            if (state.users[reg.topic]) { delete state.users[reg.topic]; delete state.notified[reg.topic]; console.log(`Abgemeldet: ${reg.topic}`); }
            continue;
        }
        const courses = Array.isArray(reg.courses) ? [...new Set(reg.courses.map(c => String(c).toLowerCase().replace(/\s+/g, '')).filter(c => /^[a-z0-9äöü]{1,12}$/.test(c)))].slice(0, 40) : [];
        if (!courses.length) continue;
        const prev = state.users[reg.topic];
        if (!prev && Object.keys(state.users).length >= MAX_USERS) continue;
        if (prev && prev.courses.join(',') === [...courses].sort().join(',')) continue;
        state.users[reg.topic] = { courses: courses.sort(), since: prev?.since || e.time, isNew: !prev };
        changed.add(reg.topic);
        console.log(`${prev ? 'Kurse geändert' : 'Neu angemeldet'}: ${reg.topic} (${courses.length} Kurse)`);
    }
    return changed;
}

// ---------- Hauptlauf ----------
export async function run(statePath, now = new Date()) {
    const before = fs.existsSync(statePath) ? fs.readFileSync(statePath, 'utf8') : '';
    let state = {};
    try { state = JSON.parse(before || '{}'); } catch { state = {}; }
    state.users ||= {};
    state.notified ||= {};

    const changedUsers = await readRegistrations(state);

    let lessons = null;
    try {
        const res = await fetch(`${SITE}/api/timetable`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        lessons = await res.json();
        if (!Array.isArray(lessons)) throw new Error('keine Liste');
    } catch (err) {
        console.log(`::warning::Stundenplan nicht erreichbar (${err.message}) – versuche es beim nächsten Lauf.`);
    }

    let sent = 0;
    if (lessons) {
        for (const [topic, user] of Object.entries(state.users)) {
            const blocks = upcomingChanges(lessons, user.courses, now);
            const known = state.notified[topic] || {};
            // Bereits Gemeldetes für heute/später behalten, damit ein kurzes Untis-Flackern
            // (Stunde fehlt einmal in der Antwort) keine doppelte Nachricht auslöst.
            const today = Number(ymd(now));
            const next = Object.fromEntries(Object.entries(known).filter(([k]) => Number(k.split('|')[0]) >= today));
            blocks.forEach(b => b.keys.forEach(k => { next[k] = b.type; }));

            try {
                if (user.isNew) {
                    // Erste Anmeldung: eine Bestätigung mit Überblick statt vieler Einzelnachrichten
                    const list = blocks.slice(0, 8).map(b => `• ${dayLabel(b.date, now).replace(/ \(.*\)/, '')} ${periodLabel(b.start, b.end).replace(/ Stunde.*/, ' Std').replace(/ \(.*\)/, '')}: ${b.subject} – ${b.type}`);
                    await publish(topic, {
                        title: 'Planwerk-Benachrichtigungen aktiv',
                        message: `Du bekommst ab jetzt eine Nachricht bei Entfall oder Eigenarbeit in deinen ${user.courses.length} Kursen.` +
                            (list.length ? `\n\nSchon geplant:\n${list.join('\n')}` : '\n\nAktuell ist nichts geändert.'),
                        tags: ['white_check_mark'],
                    });
                    sent++;
                } else if (!changedUsers.has(topic)) {
                    // Normale Runde: nur Neues oder geänderte Art (Entfall <-> Eigenarbeit) melden.
                    // (Bei geänderter Kursauswahl wird still neu abgeglichen, damit kein Nachrichtenschwall kommt.)
                    for (const b of blocks) {
                        if (b.keys.every(k => known[k] === b.type)) continue;
                        await publish(topic, message(b, now));
                        sent++;
                    }
                }
                state.notified[topic] = next;
                delete user.isNew;
            } catch (err) {
                console.log(`::warning::Senden an ${topic} fehlgeschlagen: ${err.message}`);
            }
        }
    }

    const after = JSON.stringify(state, null, 1);
    if (after !== before) fs.writeFileSync(statePath, after);
    console.log(`${Object.keys(state.users).length} Handy(s) angemeldet, ${lessons ? lessons.length : 0} Stunden geprüft, ${sent} Nachricht(en) gesendet${after !== before ? ', Zustand gespeichert' : ''}.`);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
    run(process.argv[2] || 'notify-state.json').catch(err => { console.error(err); process.exit(1); });
}
