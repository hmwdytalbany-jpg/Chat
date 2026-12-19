const express = require('express');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const app = express();

const PORT = process.env.PORT || 3000;
const ROOM_PASSWORD = process.env.ROOM_PASSWORD || 'al'; // غيّر كلمة المرور إذا أردت
const DATA_FILE = path.join(__dirname, 'messages.json');
const UPLOAD_DIR = path.join(__dirname, 'uploads', 'videos');

const MAX_AGE = 24 * 60 * 60 * 1000;
const MAX_MESSAGES = 25; // أقصى عدد للرسائل
const MAX_IMAGE_BASE64_LEN = 900 * 1024; // حد أقصى آمن للصورة المضغوطة
const MAX_VIDEO_BYTES = 2.5 * 1024 * 1024; // 2.5 MB حد أقصى للفيديو
const MAX_VIDEO_SECONDS = 10; // حد أقصى لمدة الفيديو

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

app.use(express.json({ limit: '5mb' }));
app.use(express.text({ type: '*/*', limit: '64kb' }));
app.use('/media/videos', express.static(UPLOAD_DIR, {
    maxAge: '1h',
    setHeaders(res) {
        res.setHeader('Cache-Control', 'no-store');
    }
}));

// جلسات المستخدمين وتتبع المتواجدين أونلاين
const sessions = new Map();
const activeUsers = new Map();

function deleteVideoFile(videoUrl) {
    if (!videoUrl || typeof videoUrl !== 'string') return;
    const baseName = path.basename(videoUrl);
    if (!/^[a-f0-9]+\.(mp4|webm)$/i.test(baseName)) return;
    const fullPath = path.join(UPLOAD_DIR, baseName);
    fs.unlink(fullPath, () => {});
}

// تحميل الرسائل القديمة
function loadMessages() {
    try {
        if (fs.existsSync(DATA_FILE)) {
            const data = JSON.parse(
                fs.readFileSync(DATA_FILE, 'utf8')
            );
            return Array.isArray(data) ? data : [];
        }
    } catch (err) {
        console.log('Error loading messages:', err.message);
    }
    return [];
}

let messages = loadMessages();

// حفظ الرسائل
function saveMessages() {
    try {
        fs.writeFileSync(
            DATA_FILE,
            JSON.stringify(messages, null, 2),
            'utf8'
        );
    } catch (err) {
        console.log('Save error:', err.message);
    }
}

// حذف الرسائل بعد 24 ساعة + حذف ملفات الفيديو المرتبطة
function cleanMessages() {
    const now = Date.now();
    const oldLength = messages.length;
    const kept = [];

    for (const msg of messages) {
        if (msg.timestamp && now - msg.timestamp < MAX_AGE) {
            kept.push(msg);
        } else if (msg.video) {
            deleteVideoFile(msg.video);
        }
    }

    messages = kept;

    if (messages.length !== oldLength) {
        saveMessages();
    }
}

cleanMessages();
setInterval(cleanMessages, 60 * 1000);

// تنظيف المستخدمين غير النشطين بسرعة
setInterval(() => {
    const now = Date.now();
    for (let [token, lastActive] of activeUsers.entries()) {
        if (now - lastActive > 4000) {
            activeUsers.delete(token);
        }
    }
}, 2000);

// إبطال جلسة المستخدم فوراً عند أي خروج
function revokeToken(rawToken) {
    if (!rawToken || typeof rawToken !== 'string') return;
    const cleanToken = rawToken.startsWith('Bearer ') ? rawToken.slice(7).trim() : rawToken.trim();
    if (!cleanToken) return;
    sessions.delete(cleanToken);
    activeUsers.delete(cleanToken);
}

// التحقق من تسجيل الدخول
function auth(req, res, next) {
    const token = req.headers.authorization;

    if (!token || !token.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Unauthorized' });
    }

    const cleanToken = token.slice(7);
    const session = sessions.get(cleanToken);

    if (!session || session.expires < Date.now()) {
        sessions.delete(cleanToken);
        activeUsers.delete(cleanToken);
        return res.status(401).json({ error: 'Session expired' });
    }

    activeUsers.set(cleanToken, Date.now());
    req.userName = session.name;
    req.userToken = cleanToken;
    next();
}

// تسجيل الدخول
app.post('/login', (req, res) => {
    const body = typeof req.body === 'object' && req.body !== null ? req.body : {};
    const password = body.password;
    const name = String(body.name || '').trim();

    if (password !== ROOM_PASSWORD) {
        return res.status(401).json({ error: 'Wrong password' });
    }

    if (!name || name.length > 20) {
        return res.status(400).json({ error: 'Invalid name' });
    }

    const token = crypto.randomBytes(32).toString('hex');

    sessions.set(token, {
        name,
        expires: Date.now() + 24 * 60 * 60 * 1000
    });

    activeUsers.set(token, Date.now());

    res.json({ token, name });
});

// إنهاء الجلسة فوراً عند الخروج من الصفحة أو التطبيق
app.post('/logout', (req, res) => {
    let rawToken = req.headers.authorization || '';
    if (!rawToken && typeof req.body === 'string' && req.body.trim()) {
        try {
            const parsed = JSON.parse(req.body);
            if (parsed && parsed.token) rawToken = parsed.token;
        } catch (_) {}
    } else if (!rawToken && typeof req.body === 'object' && req.body !== null && req.body.token) {
        rawToken = req.body.token;
    }

    revokeToken(rawToken);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ status: 'locked' });
});

// عدد المتصلين
app.get('/online', auth, (req, res) => {
    res.json({ count: activeUsers.size });
});

// التحقق من صحة صورة base64
function sanitizeImageDataUrl(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > MAX_IMAGE_BASE64_LEN) return null;
    const validPrefix = /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i;
    if (!validPrefix.test(trimmed)) return null;
    return trimmed;
}

// رفع فيديو خفيف (raw binary لتجنب اعتماد مكتبات خارجية)
app.post('/upload-video', auth, (req, res) => {
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    let ext = null;
    if (contentType.includes('video/webm')) ext = 'webm';
    else if (contentType.includes('video/mp4')) ext = 'mp4';

    if (!ext) {
        return res.status(400).json({ error: 'Unsupported video format' });
    }

    const chunks = [];
    let totalBytes = 0;
    let aborted = false;

    req.on('data', (chunk) => {
        if (aborted) return;
        totalBytes += chunk.length;
        if (totalBytes > MAX_VIDEO_BYTES) {
            aborted = true;
            res.status(413).json({ error: 'Video too large' });
            req.destroy();
            return;
        }
        chunks.push(chunk);
    });

    req.on('end', () => {
        if (aborted) return;
        if (totalBytes < 256) {
            return res.status(400).json({ error: 'Empty video' });
        }
        const fileName = crypto.randomBytes(12).toString('hex') + '.' + ext;
        const filePath = path.join(UPLOAD_DIR, fileName);
        try {
            fs.writeFileSync(filePath, Buffer.concat(chunks));
            res.json({ url: '/media/videos/' + fileName, sizeKB: Math.round(totalBytes / 1024) });
        } catch (err) {
            res.status(500).json({ error: 'Save failed' });
        }
    });
});

// الصفحة الرئيسية
app.get('/', (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    res.send(`<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>텐요요</title>

<style>
* { box-sizing: border-box; }
body {
    margin: 0;
    height: 100dvh;
    display: flex;
    flex-direction: column;
    background: #090612;
    color: #fff5fb;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
}
header {
    padding: 13px 18px;
    background: linear-gradient(180deg, #1a0c2e 0%, #0e071a 100%);
    border-bottom: 1px solid rgba(56, 189, 248, 0.25);
    box-shadow: 0 4px 24px rgba(168, 85, 247, 0.18);
    display: flex;
    justify-content: space-between;
    align-items: center;
    position: relative;
    z-index: 2;
}
.header-title {
    display: flex;
    align-items: center;
    gap: 10px;
}
.status-dot {
    width: 11px;
    height: 11px;
    border-radius: 50%;
    background: #22c55e;
    box-shadow: 0 0 10px rgba(34, 197, 94, 0.85);
    flex-shrink: 0;
}
.title-text {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    line-height: 1.25;
}
.title-main {
    color: #ffffff;
    font-weight: 800;
    font-size: 16px;
}
.title-sub {
    color: #e879f9;
    font-size: 12px;
    font-weight: 600;
}
#online-count {
    font-size: 12.5px;
    background: rgba(15, 23, 42, 0.75);
    border: 1.5px solid #22d3ee;
    box-shadow: inset 0 0 12px rgba(34, 211, 238, 0.22), 0 0 14px rgba(34, 211, 238, 0.28);
    padding: 6px 14px;
    border-radius: 999px;
    color: #e0f2fe;
    font-weight: 700;
}
#box {
    flex: 1;
    overflow-y: auto;
    padding: 18px 16px;
    display: flex;
    flex-direction: column;
    gap: 18px;
    position: relative;
    background-color: #090612;
    background-image:
        radial-gradient(circle at 18% 22%, rgba(34, 211, 238, 0.12) 0%, transparent 38%),
        radial-gradient(circle at 82% 35%, rgba(217, 70, 239, 0.14) 0%, transparent 42%),
        radial-gradient(circle at 50% 80%, rgba(139, 92, 246, 0.12) 0%, transparent 45%),
        linear-gradient(to right, rgba(148, 163, 184, 0.08) 1px, transparent 1px),
        linear-gradient(to bottom, rgba(148, 163, 184, 0.08) 1px, transparent 1px),
        url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='220' height='220' viewBox='0 0 220 220'%3E%3Cg fill='none' stroke='%23a855f7' stroke-opacity='0.14' stroke-width='1.5'%3E%3Cpath d='M36 44c0-7 11-7 11 0 0 6-11 12-11 12s-11-6-11-12z'/%3E%3Cpath d='M178 96c0-8 13-8 13 0 0 7-13 14-13 14s-13-7-13-14z'/%3E%3Cpath d='M62 176c0-6 9-6 9 0 0 5-9 10-9 10s-9-5-9-10z'/%3E%3C/g%3E%3Cg fill='%2338bdf8' fill-opacity='0.11'%3E%3Cellipse cx='124' cy='46' rx='4' ry='5.5'/%3E%3Cellipse cx='134' cy='43' rx='3.5' ry='5'/%3E%3Cellipse cx='142' cy='48' rx='3.5' ry='5'/%3E%3Cellipse cx='133' cy='55' rx='7' ry='5.5'/%3E%3C/g%3E%3C/svg%3E");
    background-size: 100% 100%, 100% 100%, 100% 100%, 42px 42px, 42px 42px, 220px 220px;
}
#intro-heart-overlay {
    display: none;
    position: fixed;
    inset: 0;
    z-index: 9998;
    pointer-events: none;
    user-select: none;
    align-items: center;
    justify-content: center;
    background: radial-gradient(circle, rgba(16, 24, 54, 0.52) 0%, rgba(19, 8, 38, 0.24) 55%, transparent 78%);
    backdrop-filter: blur(2px);
    opacity: 0;
    transition: opacity 0.6s ease;
}
#intro-heart-overlay.show {
    display: flex;
    opacity: 0.92;
}
#intro-heart-overlay.hide {
    opacity: 0;
}
.intro-heart-stage {
    position: relative;
    width: min(88vw, 370px);
    height: min(88vw, 370px);
    display: flex;
    align-items: center;
    justify-content: center;
}
.intro-heart-stage svg {
    width: 100%;
    height: 100%;
    overflow: visible;
    filter: drop-shadow(0 0 18px rgba(34, 211, 238, 0.45)) drop-shadow(0 0 32px rgba(232, 121, 249, 0.55));
}
.intro-heart-outer {
    stroke-dasharray: 640;
    stroke-dashoffset: 640;
}
.intro-heart-inner {
    stroke-dasharray: 520;
    stroke-dashoffset: 520;
}
.intro-heart-ring {
    stroke-dasharray: 460;
    stroke-dashoffset: 460;
}
.intro-heart-svg-text {
    opacity: 0;
    transform-box: fill-box;
    transform-origin: center;
}
#intro-heart-overlay.play .intro-heart-outer {
    animation: drawNeonHeart 1.5s cubic-bezier(0.22, 1, 0.36, 1) forwards;
}
#intro-heart-overlay.play .intro-heart-inner {
    animation: drawNeonHeartInner 1.25s 0.22s cubic-bezier(0.22, 1, 0.36, 1) forwards;
}
#intro-heart-overlay.play .intro-heart-ring {
    animation: drawHaloRing 1.4s 0.15s ease-out forwards;
}
#intro-heart-overlay.play .intro-heart-svg-text {
    animation: revealHeartMonogram 3.1s ease forwards;
}
@keyframes drawNeonHeart {
    0% { stroke-dashoffset: 640; }
    100% { stroke-dashoffset: 0; }
}
@keyframes drawNeonHeartInner {
    0% { stroke-dashoffset: 520; }
    100% { stroke-dashoffset: 0; }
}
@keyframes drawHaloRing {
    0% { stroke-dashoffset: 460; opacity: 0.2; }
    100% { stroke-dashoffset: 0; opacity: 0.65; }
}
@keyframes revealHeartMonogram {
    0% { opacity: 0; transform: scale(0.82) translateY(4px); }
    24% { opacity: 0; transform: scale(0.88) translateY(3px); }
    46% { opacity: 1; transform: scale(1.05) translateY(0); }
    82% { opacity: 1; transform: scale(1) translateY(0); }
    100% { opacity: 0; transform: scale(0.95) translateY(-2px); }
}
@keyframes floatHeart {
    0%, 100% { transform: translateY(0px) scale(1); }
    50% { transform: translateY(-4px) scale(1.12); }
}
.msg {
    background: linear-gradient(155deg, rgba(30, 58, 138, 0.58) 0%, rgba(39, 24, 82, 0.86) 100%);
    border: 1.5px solid #22d3ee;
    box-shadow:
        inset 0 0 14px rgba(34, 211, 238, 0.22),
        0 0 18px rgba(34, 211, 238, 0.26);
    padding: 13px 15px;
    border-radius: 18px;
    max-width: 82%;
    min-width: 120px;
    align-self: flex-end;
    overflow-wrap: anywhere;
    transition: transform 0.15s ease;
    touch-action: pan-y;
    user-select: none;
    position: relative;
    z-index: 1;
}
.msg::before {
    content: "🩵✨";
    position: absolute;
    top: -11px;
    right: -8px;
    font-size: 13px;
    animation: floatHeart 2.8s ease-in-out infinite;
    filter: drop-shadow(0 0 8px rgba(34, 211, 238, 0.8));
}
.msg::after {
    content: "🩷";
    position: absolute;
    bottom: -9px;
    left: 10px;
    font-size: 12px;
    opacity: 0.9;
    filter: drop-shadow(0 0 6px rgba(244, 114, 182, 0.75));
}
.msg.me {
    align-self: flex-start;
    background: linear-gradient(155deg, rgba(162, 28, 175, 0.52) 0%, rgba(112, 26, 117, 0.78) 100%);
    border: 1.5px solid #e879f9;
    box-shadow:
        inset 0 0 16px rgba(232, 121, 249, 0.25),
        0 0 20px rgba(217, 70, 239, 0.34);
}
.msg.me::before {
    content: "💖✨";
    right: auto;
    left: -9px;
    top: -12px;
    font-size: 14px;
    animation: floatHeart 2.4s ease-in-out infinite;
    filter: drop-shadow(0 0 10px rgba(244, 114, 182, 0.9));
}
.msg.me::after {
    content: "💘";
    left: auto;
    right: 12px;
    bottom: -9px;
    font-size: 12px;
    filter: drop-shadow(0 0 7px rgba(232, 121, 249, 0.85));
}
.msg-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    margin-bottom: 5px;
}
.sender-name {
    font-size: 12.5px;
    font-weight: 700;
    color: #bae6fd;
}
.msg.me .sender-name {
    color: #fae8ff;
}
.msg-img, .msg-video {
    display: block;
    max-width: 100%;
    width: auto;
    max-height: 230px;
    border-radius: 14px;
    margin-top: 6px;
    margin-bottom: 4px;
    object-fit: cover;
    cursor: pointer;
    border: 1px solid rgba(255, 255, 255, 0.25);
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
    background: #07040e;
}
.msg-text {
    display: block;
    font-size: 15.5px;
    line-height: 1.5;
    white-space: pre-wrap;
    color: #ffffff;
    text-shadow: 0 1px 3px rgba(0, 0, 0, 0.35);
    margin-top: 4px;
}
.reply-box {
    background: rgba(15, 10, 32, 0.56);
    border-right: 3px solid #f472b6;
    border-top: 1px solid rgba(255, 255, 255, 0.16);
    padding: 7px 10px;
    border-radius: 10px;
    margin-bottom: 8px;
    font-size: 12.5px;
    color: #fdf2f8;
    display: flex;
    flex-direction: column;
    gap: 3px;
}
.reply-head {
    display: flex;
    align-items: center;
    gap: 5px;
    color: #fbcfe8;
    font-weight: 700;
    font-size: 12px;
}
.reply-snippet {
    color: #ffffff;
    white-space: pre-wrap;
    overflow: hidden;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
}
.del-btn {
    background: #f1f5f9;
    color: #334155;
    border: 1px solid rgba(255, 255, 255, 0.5);
    border-radius: 8px;
    padding: 3px 7px;
    font-size: 12px;
    cursor: pointer;
    height: auto;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
    transition: transform 0.15s ease, background 0.15s ease;
}
.del-btn:hover {
    background: #fee2e2;
    color: #dc2626;
    transform: scale(1.06);
}
.time {
    display: block;
    font-size: 11px;
    color: rgba(255, 255, 255, 0.85);
    margin-top: 6px;
    text-align: left;
}
#reply-bar, #media-preview-bar {
    display: none;
    justify-content: space-between;
    align-items: center;
    background: #140b24;
    border-top: 1px solid rgba(34, 211, 238, 0.3);
    border-right: 4px solid #e879f9;
    padding: 9px 14px;
    gap: 10px;
    font-size: 13px;
    position: relative;
    z-index: 2;
}
#reply-preview {
    min-width: 0;
    flex: 1;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    color: #fce7f3;
}
#reply-preview b {
    color: #f472b6;
}
.media-thumb-wrap {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    flex: 1;
}
#media-draft-thumb {
    width: 44px;
    height: 44px;
    border-radius: 10px;
    object-fit: cover;
    border: 1px solid rgba(34, 211, 238, 0.55);
    flex-shrink: 0;
    background: #07040e;
}
#media-draft-info {
    font-size: 12.5px;
    color: #e0f2fe;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}
.small-cancel-btn {
    background: #271342;
    color: #ffffff;
    border: 1px solid rgba(232, 121, 249, 0.4);
    border-radius: 8px;
    padding: 5px 10px;
    height: auto;
    font-size: 12px;
    cursor: pointer;
    flex-shrink: 0;
}
#foot {
    display: flex;
    gap: 8px;
    padding: 12px 14px;
    background: linear-gradient(180deg, #110820 0%, #090512 100%);
    border-top: 1px solid rgba(148, 163, 184, 0.16);
    align-items: center;
    position: relative;
    z-index: 2;
}
.media-btn {
    border: 1.5px solid #22d3ee;
    border-radius: 16px;
    background: rgba(15, 23, 42, 0.85);
    color: #ffffff;
    width: 44px;
    height: 46px;
    font-size: 17px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    flex-shrink: 0;
    box-shadow: inset 0 0 10px rgba(34, 211, 238, 0.2), 0 0 12px rgba(34, 211, 238, 0.25);
}
.media-btn:active {
    transform: scale(0.96);
}
textarea {
    min-width: 0;
    flex: 1;
    padding: 11px 16px;
    border-radius: 999px;
    border: 1.5px solid #22d3ee;
    background: rgba(15, 23, 42, 0.72);
    box-shadow: inset 0 0 12px rgba(34, 211, 238, 0.16), 0 0 12px rgba(34, 211, 238, 0.18);
    color: #ffffff;
    font-size: 15px;
    resize: none;
    max-height: 120px;
    font-family: inherit;
    line-height: 1.35;
    outline: none;
}
textarea:focus {
    border-color: #e879f9;
    box-shadow: 0 0 16px rgba(232, 121, 249, 0.35);
}
#send-btn {
    border: 1.5px solid #f5d0fe;
    border-radius: 999px;
    background: linear-gradient(135deg, #ec4899 0%, #c026d3 100%);
    color: #ffffff;
    padding: 0 16px;
    font-size: 14px;
    font-weight: 700;
    cursor: pointer;
    height: 46px;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
    position: relative;
    box-shadow: 0 0 18px rgba(236, 72, 153, 0.55);
}
#send-btn:disabled {
    opacity: 0.6;
    cursor: not-allowed;
}
#send-btn::before {
    content: "🩷";
    position: absolute;
    top: -10px;
    left: 2px;
    font-size: 12px;
    animation: floatHeart 2.2s ease-in-out infinite;
    filter: drop-shadow(0 0 6px rgba(244, 114, 182, 0.9));
}
#send-btn::after {
    content: "✨";
    position: absolute;
    bottom: -9px;
    right: 6px;
    font-size: 11px;
    filter: drop-shadow(0 0 6px rgba(251, 207, 232, 0.9));
}
#send-btn:active {
    transform: scale(0.97);
}
#lightbox {
    display: none;
    position: fixed;
    inset: 0;
    z-index: 100000;
    background: rgba(8, 4, 14, 0.92);
    align-items: center;
    justify-content: center;
    padding: 18px;
}
#lightbox.open {
    display: flex;
}
#lightbox img, #lightbox video {
    max-width: 96vw;
    max-height: 88vh;
    border-radius: 16px;
    border: 1px solid rgba(34, 211, 238, 0.45);
    box-shadow: 0 10px 35px rgba(0, 0, 0, 0.7);
}

#auth-screen {
    position: fixed;
    inset: 0;
    background: radial-gradient(circle at top, #1d0c36 0%, #090612 72%);
    z-index: 99999;
    display: flex;
    justify-content: center;
    align-items: center;
}
.auth-card {
    background: rgba(20, 10, 36, 0.95);
    border: 1.5px solid rgba(34, 211, 238, 0.45);
    box-shadow: 0 0 28px rgba(168, 85, 247, 0.25);
    width: 90%;
    max-width: 350px;
    padding: 25px;
    border-radius: 20px;
    display: flex;
    flex-direction: column;
    gap: 15px;
    text-align: center;
}
.auth-card input {
    width: 100%;
    flex: none;
    text-align: center;
    padding: 12px;
    border-radius: 12px;
    border: 1px solid rgba(34, 211, 238, 0.35);
    background: #0d0718;
    color: white;
    font-size: 16px;
}
.auth-card button {
    border: 1px solid #f5d0fe;
    border-radius: 12px;
    background: linear-gradient(135deg, #ec4899 0%, #c026d3 100%);
    color: white;
    padding: 12px;
    font-size: 15px;
    font-weight: bold;
    cursor: pointer;
    height: 48px;
    box-shadow: 0 0 16px rgba(236, 72, 153, 0.45);
}

#chat-container {
    display: none;
    flex-direction: column;
    height: 100dvh;
}
</style>
</head>

<body>

<div id="intro-heart-overlay" aria-hidden="true">
    <div class="intro-heart-stage">
        <svg viewBox="0 0 240 220" fill="none" xmlns="http://www.w3.org/2000/svg">
            <defs>
                <linearGradient id="neonHeartStroke" x1="25" y1="20" x2="215" y2="195" gradientUnits="userSpaceOnUse">
                    <stop offset="0%" stop-color="#22d3ee"/>
                    <stop offset="52%" stop-color="#f472b6"/>
                    <stop offset="100%" stop-color="#c084fc"/>
                </linearGradient>
                <linearGradient id="neonInnerStroke" x1="55" y1="45" x2="185" y2="170" gradientUnits="userSpaceOnUse">
                    <stop offset="0%" stop-color="#a5f3fc"/>
                    <stop offset="100%" stop-color="#f5d0fe"/>
                </linearGradient>
                <radialGradient id="neonHeartCore" cx="50%" cy="46%" r="55%">
                    <stop offset="0%" stop-color="rgba(232, 121, 249, 0.24)"/>
                    <stop offset="60%" stop-color="rgba(34, 211, 238, 0.10)"/>
                    <stop offset="100%" stop-color="rgba(15, 10, 32, 0.02)"/>
                </radialGradient>
            </defs>

            <circle class="intro-heart-ring" cx="120" cy="108" r="78" stroke="url(#neonInnerStroke)" stroke-width="1.2" stroke-dasharray="6 8" opacity="0.55"/>
            <path d="M120 184 C120 184 34 130 34 68 C34 40 56 23 82 23 C99 23 112 32 120 46 C128 32 141 23 158 23 C184 23 206 40 206 68 C206 130 120 184 120 184 Z" fill="url(#neonHeartCore)"/>
            <path class="intro-heart-outer" d="M120 184 C120 184 34 130 34 68 C34 40 56 23 82 23 C99 23 112 32 120 46 C128 32 141 23 158 23 C184 23 206 40 206 68 C206 130 120 184 120 184 Z" stroke="url(#neonHeartStroke)" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/>
            <path class="intro-heart-inner" d="M120 166 C120 166 50 122 50 72 C50 50 67 37 88 37 C101 37 112 44 120 55 C128 44 139 37 152 37 C173 37 190 50 190 72 C190 122 120 166 120 166 Z" stroke="url(#neonInnerStroke)" stroke-width="1.4" opacity="0.72"/>
            <circle cx="42" cy="36" r="2.2" fill="#22d3ee" opacity="0.85"/>
            <circle cx="198" cy="38" r="2.4" fill="#f472b6" opacity="0.85"/>
            <circle cx="120" cy="14" r="2" fill="#e879f9" opacity="0.9"/>
            <text class="intro-heart-svg-text" x="120" y="99" text-anchor="middle" dominant-baseline="middle" fill="#ffffff" stroke="#c026d3" stroke-width="0.7" font-family="Georgia, 'Times New Roman', serif" font-style="italic" font-weight="bold" font-size="26" letter-spacing="1.6">♾️=A+L👩‍❤️‍👨</text>
        </svg>
    </div>
</div>

<div id="lightbox" onclick="closeLightbox()">
    <img id="lightbox-img" alt="عرض الصورة" style="display:none">
    <video id="lightbox-video" controls playsinline style="display:none" onclick="event.stopPropagation()"></video>
</div>

<div id="auth-screen">
    <div class="auth-card">
        <h3>🎁🎉 상품은 여기에서</h3>
        <input id="pass-input" type="password" placeholder="비밀번호 " autocomplete="off">
        <input id="name-input" type="text" maxlength="20" placeholder="여권 " autocomplete="off">
        <button onclick="login()">Enter</button>
        <p id="error" style="color: #ef4444; margin:0;"></p>
    </div>
</div>

<div id="chat-container">
    <header>
        <div class="header-title">
            <span class="status-dot"></span>
            <div class="title-text">
                <span class="title-main">شات آمن</span>
                <span class="title-sub">غرفة محادثة • 텐요요</span>
            </div>
        </div>
        <span id="online-count">👥 متصلين: 0</span>
    </header>

    <div id="box"></div>

    <div id="reply-bar">
        <div id="reply-preview" dir="auto"></div>
        <button class="small-cancel-btn" onclick="clearReply()">✕</button>
    </div>

    <div id="media-preview-bar">
        <div class="media-thumb-wrap">
            <img id="media-draft-thumb" alt="معاينة">
            <span id="media-draft-info">جاهز للإرسال</span>
        </div>
        <button class="small-cancel-btn" onclick="clearDraftMedia()">✕</button>
    </div>

    <div id="foot">
        <input type="file" id="img-input" accept="image/jpeg,image/png,image/webp,image/jpg" style="display:none" onchange="handleImageSelect(event)">
        <input type="file" id="vid-input" accept="video/mp4,video/webm" style="display:none" onchange="handleVideoSelect(event)">
        <button class="media-btn" id="img-btn" type="button" title="إرسال صورة" onclick="pickingMedia = true; document.getElementById('img-input').click()">🖼️</button>
        <button class="media-btn" id="vid-btn" type="button" title="فيديو خفيف (حتى 10 ثواني / 2.5MB)" onclick="pickingMedia = true; document.getElementById('vid-input').click()">🎬</button>
        <textarea id="m" dir="auto" rows="1" maxlength="1000" placeholder="اكتب رسالتك..." onkeydown="if(event.key==='Enter' && !event.shiftKey){event.preventDefault(); sendText();}"></textarea>
        <button id="send-btn" onclick="sendText()">➤ إرسال</button>
    </div>
</div>

<script>
let name = '';
let token = '';
let lastData = '';
let loading = false;
let sending = false;
let replyingTo = null;
let draftImage = null;
let draftVideoFile = null;
let draftVideoMeta = null;
let pickingMedia = false;
let blurLockTimer = null;
let introTimer = null;
let hideTimer = null;
let repeatEveryTwoMinTimer = null;
const TWO_MINUTES_MS = 1 * 60 * 1000;
const MAX_RAW_MB = 15;
const MAX_SIDE = 900;
const JPEG_QUALITY = 0.65;
const MAX_VIDEO_BYTES = 2.5 * 1024 * 1024;
const MAX_VIDEO_SECONDS = 10;

const box = document.getElementById('box');
const introOverlay = document.getElementById('intro-heart-overlay');

function openLightboxImage(src) {
    const lb = document.getElementById('lightbox');
    const lbImg = document.getElementById('lightbox-img');
    const lbVid = document.getElementById('lightbox-video');
    lbVid.pause();
    lbVid.style.display = 'none';
    lbVid.removeAttribute('src');
    lbImg.src = src;
    lbImg.style.display = 'block';
    lb.classList.add('open');
}

function openLightboxVideo(src) {
    const lb = document.getElementById('lightbox');
    const lbImg = document.getElementById('lightbox-img');
    const lbVid = document.getElementById('lightbox-video');
    lbImg.style.display = 'none';
    lbImg.removeAttribute('src');
    lbVid.src = src;
    lbVid.style.display = 'block';
    lb.classList.add('open');
}

function closeLightbox() {
    const lb = document.getElementById('lightbox');
    const lbVid = document.getElementById('lightbox-video');
    lbVid.pause();
    lbVid.removeAttribute('src');
    lbVid.style.display = 'none';
    document.getElementById('lightbox-img').removeAttribute('src');
    document.getElementById('lightbox-img').style.display = 'none';
    lb.classList.remove('open');
}

function triggerHeartOnce() {
    clearTimeout(introTimer);
    clearTimeout(hideTimer);

    introOverlay.classList.remove('show', 'hide', 'play');
    void introOverlay.offsetWidth;
    introOverlay.classList.add('show', 'play');

    introTimer = setTimeout(() => {
        introOverlay.classList.add('hide');
        hideTimer = setTimeout(() => {
            introOverlay.classList.remove('show', 'hide', 'play');
        }, 600);
    }, 3000);
}

function startHeartSchedule() {
    clearInterval(repeatEveryTwoMinTimer);
    triggerHeartOnce();
    repeatEveryTwoMinTimer = setInterval(() => {
        if (token && !document.hidden) {
            triggerHeartOnce();
        }
    }, TWO_MINUTES_MS);
}

function stopHeartSchedule() {
    clearTimeout(introTimer);
    clearTimeout(hideTimer);
    clearInterval(repeatEveryTwoMinTimer);
    repeatEveryTwoMinTimer = null;
    introOverlay.classList.remove('show', 'hide', 'play');
}

function setReply(msgObj) {
    const previewText = msgObj.text
        ? String(msgObj.text).slice(0, 80)
        : (msgObj.video ? '🎬 فيديو' : (msgObj.image ? '📷 صورة' : ''));
    replyingTo = {
        name: msgObj.name,
        text: previewText
    };
    const preview = document.getElementById('reply-preview');
    preview.replaceChildren();

    const label = document.createElement('span');
    label.textContent = '↩ رد على ';
    const who = document.createElement('b');
    who.textContent = replyingTo.name;
    const snip = document.createElement('span');
    snip.textContent = ': ' + replyingTo.text;

    preview.appendChild(label);
    preview.appendChild(who);
    preview.appendChild(snip);

    document.getElementById('reply-bar').style.display = 'flex';
    document.getElementById('m').focus();
}

function clearReply() {
    replyingTo = null;
    document.getElementById('reply-preview').replaceChildren();
    document.getElementById('reply-bar').style.display = 'none';
}

function clearDraftMedia() {
    draftImage = null;
    draftVideoFile = null;
    draftVideoMeta = null;
    pickingMedia = false;
    document.getElementById('img-input').value = '';
    document.getElementById('vid-input').value = '';
    const thumb = document.getElementById('media-draft-thumb');
    thumb.removeAttribute('src');
    thumb.style.display = 'none';
    document.getElementById('media-preview-bar').style.display = 'none';
}

function compressImageFile(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('Read failed'));
        reader.onload = () => {
            const img = new Image();
            img.onerror = () => reject(new Error('Image load failed'));
            img.onload = () => {
                let { width, height } = img;
                if (width > MAX_SIDE || height > MAX_SIDE) {
                    if (width >= height) {
                        height = Math.round((height * MAX_SIDE) / width);
                        width = MAX_SIDE;
                    } else {
                        width = Math.round((width * MAX_SIDE) / height);
                        height = MAX_SIDE;
                    }
                }
                const canvas = document.createElement('canvas');
                canvas.width = Math.max(1, width);
                canvas.height = Math.max(1, height);
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

                const compressed = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
                const approxKB = Math.round((compressed.length * 3) / 4 / 1024);
                resolve({ dataUrl: compressed, approxKB });
            };
            img.src = reader.result;
        };
        reader.readAsDataURL(file);
    });
}

async function handleImageSelect(event) {
    const file = event.target.files && event.target.files[0];
    pickingMedia = false;
    if (!file) return;

    if (!file.type || !file.type.startsWith('image/')) {
        alert('يرجى اختيار صورة فقط');
        event.target.value = '';
        return;
    }

    if (file.size > MAX_RAW_MB * 1024 * 1024) {
        alert('حجم الصورة كبير جداً');
        event.target.value = '';
        return;
    }

    try {
        const result = await compressImageFile(file);
        if (result.dataUrl.length > 880 * 1024) {
            alert('الصورة ما زالت كبيرة بعد الضغط، جرّب صورة أصغر');
            event.target.value = '';
            return;
        }
        draftVideoFile = null;
        draftVideoMeta = null;
        draftImage = result.dataUrl;
        const thumb = document.getElementById('media-draft-thumb');
        thumb.src = draftImage;
        thumb.style.display = 'block';
        document.getElementById('media-draft-info').textContent = 'صورة مضغوطة (~' + result.approxKB + ' KB)';
        document.getElementById('media-preview-bar').style.display = 'flex';
    } catch (e) {
        alert('تعذر تجهيز الصورة');
        clearDraftMedia();
    }
}

function inspectVideoDuration(file) {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const vid = document.createElement('video');
        vid.preload = 'metadata';
        vid.onloadedmetadata = () => {
            const dur = vid.duration || 0;
            URL.revokeObjectURL(url);
            resolve(dur);
        };
        vid.onerror = () => {
            URL.revokeObjectURL(url);
            reject(new Error('Invalid video'));
        };
        vid.src = url;
    });
}

async function handleVideoSelect(event) {
    const file = event.target.files && event.target.files[0];
    pickingMedia = false;
    if (!file) return;

    if (!['video/mp4', 'video/webm'].includes(file.type)) {
        alert('يُقبل MP4 أو WebM فقط لتقليل الحجم');
        event.target.value = '';
        return;
    }

    if (file.size > MAX_VIDEO_BYTES) {
        alert('الحد الأقصى للفيديو 2.5 MB حتى لا يستهلك مساحة');
        event.target.value = '';
        return;
    }

    try {
        const duration = await inspectVideoDuration(file);
        if (duration > MAX_VIDEO_SECONDS) {
            alert('مدة الفيديو يجب أن تكون 10 ثوانٍ أو أقل');
            event.target.value = '';
            return;
        }

        draftImage = null;
        draftVideoFile = file;
        const sizeKB = Math.round(file.size / 1024);
        draftVideoMeta = { sizeKB, duration: Math.round(duration) };

        const thumb = document.getElementById('media-draft-thumb');
        thumb.removeAttribute('src');
        thumb.style.display = 'none';
        document.getElementById('media-draft-info').textContent = '🎬 فيديو خفيف (' + sizeKB + ' KB • ' + Math.max(1, Math.round(duration)) + 's)';
        document.getElementById('media-preview-bar').style.display = 'flex';
    } catch (e) {
        alert('تعذر قراءة الفيديو');
        clearDraftMedia();
    }
}

function attachSwipeReply(el, msgObj) {
    let startX = 0;
    let currentX = 0;
    let swiping = false;

    el.addEventListener('touchstart', (e) => {
        if (e.target.closest('.del-btn') || e.target.closest('.msg-img') || e.target.closest('.msg-video')) return;
        if (e.touches.length !== 1) return;
        startX = e.touches[0].clientX;
        currentX = 0;
        swiping = true;
    }, { passive: true });

    el.addEventListener('touchmove', (e) => {
        if (!swiping) return;
        const dx = e.touches[0].clientX - startX;
        if (Math.abs(dx) > 12) {
            currentX = Math.max(-70, Math.min(70, dx));
            el.style.transform = 'translateX(' + currentX + 'px)';
        }
    }, { passive: true });

    el.addEventListener('touchend', () => {
        if (!swiping) return;
        swiping = false;
        el.style.transform = '';
        if (Math.abs(currentX) >= 45) {
            setReply(msgObj);
        }
        currentX = 0;
    });
}

function notifyServerLock(activeToken) {
    if (!activeToken) return;
    try {
        fetch('/logout', {
            method: 'POST',
            headers: {
                'Authorization': 'Bearer ' + activeToken,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ token: activeToken }),
            keepalive: true
        }).catch(() => {});
    } catch (_) {}
}

function lockScreen() {
    clearTimeout(blurLockTimer);
    blurLockTimer = null;

    const currentToken = token;
    sessionStorage.removeItem('chatToken');
    sessionStorage.removeItem('chatName');
    localStorage.removeItem('chatToken');
    localStorage.removeItem('chatName');

    token = '';
    name = '';
    lastData = '';
    pickingMedia = false;

    const passInput = document.getElementById('pass-input');
    if (passInput) passInput.value = '';

    stopHeartSchedule();
    clearReply();
    clearDraftMedia();
    closeLightbox();
    box.replaceChildren();
    document.getElementById('online-count').textContent = '👥 متصلين: 0';
    document.getElementById('chat-container').style.display = 'none';
    document.getElementById('auth-screen').style.display = 'flex';

    if (currentToken) {
        notifyServerLock(currentToken);
    }
}

lockScreen();

async function api(url, options = {}) {
    if (!token) throw new Error('Locked');
    options.headers = { ...options.headers, Authorization: 'Bearer ' + token };
    const response = await fetch(url, options);
    if (response.status === 401) {
        lockScreen();
        throw new Error('Session expired');
    }
    if (!response.ok) throw new Error('Request failed');
    return response;
}

async function login() {
    const passInput = document.getElementById('pass-input');
    const password = passInput.value;
    const enteredName = document.getElementById('name-input').value.trim();
    const error = document.getElementById('error');
    error.textContent = '';

    if (!password || !enteredName) {
        error.textContent = 'أدخل كلمة المرور والاسم';
        return;
    }

    try {
        const response = await fetch('/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password, name: enteredName })
        });
        const data = await response.json();
        if (!response.ok) {
            error.textContent = 'كلمة المرور غير صحيحة';
            return;
        }
        passInput.value = '';
        token = data.token;
        name = data.name;

        document.getElementById('auth-screen').style.display = 'none';
        document.getElementById('chat-container').style.display = 'flex';

        startHeartSchedule();

        lastData = '';
        load();
    } catch (e) {
        error.textContent = 'تعذر الاتصال بالسيرفر';
    }
}

function handleInstantExitGuard() {
    if (!token) return;
    if (pickingMedia) return;
    lockScreen();
}

document.addEventListener('visibilitychange', function() {
    if (document.hidden) {
        handleInstantExitGuard();
    } else if (!token) {
        lockScreen();
    }
});

window.addEventListener('blur', function() {
    if (!token || pickingMedia) return;
    clearTimeout(blurLockTimer);
    blurLockTimer = setTimeout(() => {
        if (token && !pickingMedia && !document.hasFocus()) {
            lockScreen();
        }
    }, 120);
});

window.addEventListener('focus', function() {
    clearTimeout(blurLockTimer);
    blurLockTimer = null;
    if (!token) {
        lockScreen();
    }
});

window.addEventListener('pagehide', function() {
    handleInstantExitGuard();
});

window.addEventListener('pageshow', function(event) {
    if (event.persisted || !token) {
        lockScreen();
    }
});

window.addEventListener('freeze', function() {
    handleInstantExitGuard();
});

async function deleteMsg(id) {
    try {
        await api('/delete/' + encodeURIComponent(id), {
            method: 'DELETE'
        });
        lastData = '';
        load();
    } catch (e) {
        alert('تعذر حذف الرسالة');
    }
}

async function load() {
    if (!token || loading) return;
    loading = true;
    try {
        const [msgRes, onlineRes] = await Promise.all([
            api('/messages', { cache: 'no-store' }),
            api('/online', { cache: 'no-store' })
        ]);

        if (!token) return;

        const data = await msgRes.json();
        const onlineData = await onlineRes.json();

        if (!token) return;

        document.getElementById('online-count').textContent = '👥 متصلين: ' + onlineData.count;

        const snapshot = JSON.stringify(data);
        if (snapshot !== lastData) {
            const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 100;
            lastData = snapshot;
            box.replaceChildren();

            data.forEach(d => {
                const isMe = d.name === name;
                const msg = document.createElement('div');
                msg.className = 'msg' + (isMe ? ' me' : '');

                if (d.replyTo && d.replyTo.name) {
                    const rBox = document.createElement('div');
                    rBox.className = 'reply-box';

                    const rHead = document.createElement('div');
                    rHead.className = 'reply-head';
                    rHead.textContent = '↩ رد على ' + d.replyTo.name;

                    const rTxt = document.createElement('div');
                    rTxt.className = 'reply-snippet';
                    rTxt.setAttribute('dir', 'auto');
                    rTxt.textContent = d.replyTo.text || '';

                    rBox.appendChild(rHead);
                    rBox.appendChild(rTxt);
                    msg.appendChild(rBox);
                }

                const top = document.createElement('div');
                top.className = 'msg-top';

                const username = document.createElement('span');
                username.className = 'sender-name';
                username.textContent = d.name;
                top.appendChild(username);

                if (isMe && d.id) {
                    const delBtn = document.createElement('button');
                    delBtn.className = 'del-btn';
                    delBtn.title = 'حذف';
                    delBtn.textContent = '🗑️';
                    delBtn.onclick = () => deleteMsg(d.id);
                    top.appendChild(delBtn);
                }

                msg.appendChild(top);

                if (d.image) {
                    const imgEl = document.createElement('img');
                    imgEl.className = 'msg-img';
                    imgEl.src = d.image;
                    imgEl.loading = 'lazy';
                    imgEl.decoding = 'async';
                    imgEl.alt = 'صورة مرسلة';
                    imgEl.onclick = (e) => {
                        e.stopPropagation();
                        openLightboxImage(d.image);
                    };
                    msg.appendChild(imgEl);
                }

                if (d.video) {
                    const vidEl = document.createElement('video');
                    vidEl.className = 'msg-video';
                    vidEl.src = d.video;
                    vidEl.controls = true;
                    vidEl.playsInline = true;
                    vidEl.preload = 'metadata';
                    vidEl.ondblclick = (e) => {
                        e.stopPropagation();
                        openLightboxVideo(d.video);
                    };
                    msg.appendChild(vidEl);
                }

                if (d.text) {
                    const text = document.createElement('div');
                    text.className = 'msg-text';
                    text.setAttribute('dir', 'auto');
                    text.textContent = d.text;
                    msg.appendChild(text);
                }

                const time = document.createElement('span');
                time.className = 'time';
                time.textContent = d.time || '';

                msg.appendChild(time);
                attachSwipeReply(msg, d);
                box.appendChild(msg);
            });

            if (nearBottom) box.scrollTop = box.scrollHeight;
        }
    } catch (e) {
        console.log(e.message);
    } finally {
        loading = false;
    }
}

setInterval(load, 2000);

async function sendText() {
    if (sending) return;
    const input = document.getElementById('m');
    const sendBtn = document.getElementById('send-btn');
    const text = input.value.trim();
    const imageToSend = draftImage;
    const videoToSend = draftVideoFile;

    if (!text && !imageToSend && !videoToSend) return;

    sending = true;
    sendBtn.disabled = true;

    try {
        let uploadedVideoUrl = null;
        if (videoToSend) {
            const upRes = await api('/upload-video', {
                method: 'POST',
                headers: { 'Content-Type': videoToSend.type },
                body: videoToSend
            });
            const upData = await upRes.json();
            uploadedVideoUrl = upData.url;
        }

        const payload = { text, name };
        if (imageToSend) payload.image = imageToSend;
        if (uploadedVideoUrl) payload.video = uploadedVideoUrl;
        if (replyingTo) payload.replyTo = replyingTo;

        input.value = '';
        clearReply();
        clearDraftMedia();

        await api('/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        load();
    } catch (e) {
        alert('تعذر إرسال الرسالة أو الفيديو');
    } finally {
        sending = false;
        sendBtn.disabled = false;
    }
}
</script>
</body>
</html>`);
});

// جلب الرسائل
app.get('/messages', auth, (req, res) => {
    cleanMessages();
    res.setHeader('Cache-Control', 'no-store');
    res.json(messages);
});

// إرسال رسالة
app.post('/send', auth, (req, res) => {
    const safeText = typeof req.body.text === 'string' ? req.body.text.trim().slice(0, 1000) : '';
    const safeImage = sanitizeImageDataUrl(req.body.image);

    let safeVideo = null;
    if (typeof req.body.video === 'string') {
        const baseName = path.basename(req.body.video);
        const expectedPath = '/media/videos/' + baseName;
        if (req.body.video === expectedPath && /^[a-f0-9]+\.(mp4|webm)$/i.test(baseName)) {
            if (fs.existsSync(path.join(UPLOAD_DIR, baseName))) {
                safeVideo = expectedPath;
            }
        }
    }

    if (!safeText && !safeImage && !safeVideo) {
        return res.status(400).json({ error: 'Empty message' });
    }

    let safeReply = null;
    if (req.body.replyTo && typeof req.body.replyTo === 'object') {
        const rName = String(req.body.replyTo.name || '').trim().slice(0, 20);
        const rText = String(req.body.replyTo.text || '').trim().slice(0, 80);
        if (rName && rText) {
            safeReply = { name: rName, text: rText };
        }
    }

    cleanMessages();
    const now = Date.now();
    const senderName = req.userName || String(req.body.name || 'مستخدم').trim().slice(0, 20);

    messages.push({
        id: crypto.randomBytes(8).toString('hex'),
        name: senderName,
        text: safeText,
        image: safeImage,
        video: safeVideo,
        replyTo: safeReply,
        timestamp: now,
        time: new Date(now).toLocaleTimeString('ar-IQ', {
            hour: '2-digit',
            minute: '2-digit'
        })
    });

    if (messages.length > MAX_MESSAGES) {
        const overflow = messages.slice(0, messages.length - MAX_MESSAGES);
        overflow.forEach(m => {
            if (m.video) deleteVideoFile(m.video);
        });
        messages = messages.slice(-MAX_MESSAGES);
    }

    saveMessages();
    res.json({ status: 'ok' });
});

// حذف رسالة للجميع
app.delete('/delete/:id', auth, (req, res) => {
    const msgId = req.params.id;
    const index = messages.findIndex(m => m.id === msgId);

    if (index === -1) {
        return res.status(404).json({ error: 'Message not found' });
    }

    if (messages[index].name !== req.userName) {
        return res.status(403).json({ error: 'Forbidden' });
    }

    const removed = messages.splice(index, 1)[0];
    if (removed && removed.video) {
        deleteVideoFile(removed.video);
    }
    saveMessages();
    res.json({ status: 'deleted' });
});

app.listen(PORT, '0.0.0.0', () => {
    console.log('Chat server running on port ' + PORT);
});
