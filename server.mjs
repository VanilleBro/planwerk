import express from 'express';
import { WebUntis } from 'webuntis';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.static(__dirname));
app.use(express.json());

const UNTIS_CONFIG = {
    school: process.env.UNTIS_SCHOOL || "anno-gym-siegburg",
    username: process.env.UNTIS_USER || "EF",
    password: process.env.UNTIS_PASSWORD || "580292Qa",
    server: process.env.UNTIS_SERVER || "anno-gym-siegburg.webuntis.com"
};

function parseElements(list) {
    if (!Array.isArray(list)) return [];
    return list.map(item => ({
        id: item.id || 0,
        name: item.name || item.element?.name || "",
        longname: item.longname || item.longName || item.element?.longName || item.name || ""
    }));
}

async function fetchTimetableFromUntis() {
    const untis = new WebUntis(
        UNTIS_CONFIG.school,
        UNTIS_CONFIG.username,
        UNTIS_CONFIG.password,
        UNTIS_CONFIG.server
    );

    try {
        await untis.login();
        const today = new Date();
        const nextDays = new Date();
        nextDays.setDate(today.getDate() + 7);

        const timetable = await untis.getOwnTimetableForRange(today, nextDays);
        await untis.logout();

        return timetable.map(lesson => ({
            id: lesson.id,
            date: lesson.date,
            startTime: lesson.startTime,
            endTime: lesson.endTime,
            sg: lesson.sg || lesson.studentGroup || "",
            substText: lesson.substText || "",
            activityType: lesson.activityType || lesson.lessonText || "Unterricht",
            code: lesson.code || "",
            te: parseElements(lesson.te || lesson.teachers),
            su: parseElements(lesson.su || lesson.subjects),
            ro: parseElements(lesson.ro || lesson.rooms)
        }));
    } catch (error) {
        try { await untis.logout(); } catch (e) {}
        throw error;
    }
}

// Handy-Benachrichtigungen laufen über notify/check.mjs (GitHub Action + ntfy),
// weil Vercel-Funktionen keinen dauerhaften Timer haben.

app.get('/api/timetable', async (req, res) => {
    try {
        const data = await fetchTimetableFromUntis();
        res.json(data);
    } catch (error) {
        res.status(500).json({ error: "Stundenplan-Fehler", details: error.message });
    }
});

app.listen(PORT, () => console.log(`Server läuft auf Port ${PORT}`));

export default app;