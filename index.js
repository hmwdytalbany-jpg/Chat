const express = require('express');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const app = express();

const PORT = process.env.PORT || 3000;
const ROOM_PASSWORD = process.env.ROOM_PASSWORD || 'al'; // غيّر كلمة المرور إذا أردت
const DATA_FILE = path.join(__dirname, 'messages.json');

const BG_CANDIDATES = ['bg.jpg', 'bg.jpeg', 'bg.png', 'bg.webp'].map(f => path.join(__dirname, f));

const MAX_AGE = 24 * 60 * 60 * 1000;
const MAX_MESSAGES = 25; // أقصى عدد للرسائل
const MAX_IMAGE_BASE64_LEN = 900 * 1024; // حد أقصى آمن للصورة المضغوطة

app.use(express.json({ limit: '5mb' }));
app.use(express.text({ type: '*/*', limit: '64kb' }));

// جلسات المستخدمين وتتبع المتواجدين أونلاين
const sessions = new Map();
const activeUsers = new Map();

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

// حذف الرسائل بعد 24 ساعة
function cleanMessages() {
    const now = Date.now();
    const oldLength = messages.length;

    messages = messages.filter(msg =>
        msg.timestamp &&
        now - msg.timestamp < MAX_AGE
    );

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

// خلفية اختيارية من ملف bg.jpg / bg.png / bg.webp
app.get('/bg', auth, (req, res) => {
    const found = BG_CANDIDATES.find(p => fs.existsSync(p));
    if (!found) {
        return res.status(404).end();
    }
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(found);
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
    background: #060b16;
    color: #fff5fb;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
}

/* Header Cyber Glass */
header {
    padding: 12px 16px;
    background: linear-gradient(180deg, rgba(16, 26, 48, 0.96) 0%, rgba(9, 14, 28, 0.96) 100%);
    border-bottom: 1.5px solid rgba(56, 189, 248, 0.45);
    box-shadow: 0 4px 24px rgba(14, 165, 233, 0.2), inset 0 -1px 0 rgba(192, 132, 252, 0.25);
    display: flex;
    justify-content: space-between;
    align-items: center;
    position: relative;
    z-index: 2;
}
header::after {
    content: "";
    position: absolute;
    bottom: -2px;
    left: 50%;
    transform: translateX(-50%);
    width: 140px;
    height: 3px;
    background: linear-gradient(90deg, transparent, #22d3ee, #c084fc, transparent);
}
.header-title {
    display: flex;
    align-items: center;
    gap: 10px;
}
.status-dot {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: #10b981;
    box-shadow: 0 0 12px rgba(16, 185, 129, 0.95);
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
    color: #94a3b8;
    font-size: 11.5px;
    font-weight: 600;
}
#online-count {
    font-size: 12px;
    background: rgba(8, 22, 42, 0.85);
    border: 1.5px solid rgba(34, 211, 238, 0.75);
    box-shadow: inset 0 0 12px rgba(34, 211, 238, 0.22), 0 0 14px rgba(34, 211, 238, 0.22);
    padding: 6px 13px;
    border-radius: 10px;
    clip-path: polygon(8px 0, 100% 0, 100% calc(100% - 8px), calc(100% - 8px) 100%, 0 100%, 0 8px);
    color: #e0f2fe;
    font-weight: 700;
}

/* Chat Stage + Canvas + Custom Image */
.chat-stage {
    flex: 1;
    position: relative;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    background: #060b16;
}
#bg-canvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    z-index: 0;
    pointer-events: none;
    display: block;
}
#bg-photo {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    z-index: 1;
    pointer-events: none;
    display: none;
}
.chat-bg-overlay {
    position: absolute;
    inset: 0;
    z-index: 2;
    pointer-events: none;
    background: linear-gradient(180deg, rgba(6, 12, 26, 0.34) 0%, rgba(12, 10, 28, 0.24) 55%, rgba(7, 10, 20, 0.56) 100%);
}
#box {
    flex: 1;
    overflow-y: auto;
    padding: 18px 15px 22px;
    display: flex;
    flex-direction: column;
    gap: 16px;
    position: relative;
    z-index: 3;
}

/* Intro Heart Overlay */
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
#intro-heart-overlay.show { display: flex; opacity: 0.92; }
#intro-heart-overlay.hide { opacity: 0; }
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
.intro-heart-outer { stroke-dasharray: 640; stroke-dashoffset: 640; }
.intro-heart-inner { stroke-dasharray: 520; stroke-dashoffset: 520; }
.intro-heart-ring { stroke-dasharray: 460; stroke-dashoffset: 460; }
.intro-heart-svg-text { opacity: 0; transform-box: fill-box; transform-origin: center; }
#intro-heart-overlay.play .intro-heart-outer { animation: drawNeonHeart 1.5s cubic-bezier(0.22, 1, 0.36, 1) forwards; }
#intro-heart-overlay.play .intro-heart-inner { animation: drawNeonHeartInner 1.25s 0.22s cubic-bezier(0.22, 1, 0.36, 1) forwards; }
#intro-heart-overlay.play .intro-heart-ring { animation: drawHaloRing 1.4s 0.15s ease-out forwards; }
#intro-heart-overlay.play .intro-heart-svg-text { animation: revealHeartMonogram 3.1s ease forwards; }
@keyframes drawNeonHeart { 0% { stroke-dashoffset: 640; } 100% { stroke-dashoffset: 0; } }
@keyframes drawNeonHeartInner { 0% { stroke-dashoffset: 520; } 100% { stroke-dashoffset: 0; } }
@keyframes drawHaloRing { 0% { stroke-dashoffset: 460; opacity: 0.2; } 100% { stroke-dashoffset: 0; opacity: 0.65; } }
@keyframes revealHeartMonogram {
    0% { opacity: 0; transform: scale(0.82) translateY(4px); }
    24% { opacity: 0; transform: scale(0.88) translateY(3px); }
    46% { opacity: 1; transform: scale(1.05) translateY(0); }
    82% { opacity: 1; transform: scale(1) translateY(0); }
    100% { opacity: 0; transform: scale(0.95) translateY(-2px); }
}

/* Cyber Glass Message Cards */
.msg {
    background: linear-gradient(155deg, rgba(10, 32, 58, 0.84) 0%, rgba(12, 20, 42, 0.9) 100%);
    backdrop-filter: blur(10px);
    -webkit-backdrop-filter: blur(10px);
    border: 1.5px solid rgba(34, 211, 238, 0.82);
    box-shadow:
        inset 0 0 16px rgba(34, 211, 238, 0.2),
        0 0 20px rgba(34, 211, 238, 0.24);
    padding: 12px 15px;
    border-radius: 14px;
    clip-path: polygon(14px 0, 100% 0, 100% calc(100% - 14px), calc(100% - 14px) 100%, 0 100%, 0 14px);
    max-width: 82%;
    min-width: 140px;
    align-self: flex-end;
    overflow-wrap: anywhere;
    transition: transform 0.15s ease;
    touch-action: pan-y;
    user-select: none;
    position: relative;
    z-index: 1;
}
.msg.me {
    align-self: flex-start;
    background: linear-gradient(155deg, rgba(58, 17, 74, 0.86) 0%, rgba(28, 14, 48, 0.92) 100%);
    border: 1.5px solid rgba(217, 70, 239, 0.88);
    box-shadow:
        inset 0 0 18px rgba(217, 70, 239, 0.24),
        0 0 22px rgba(192, 132, 252, 0.28);
    clip-path: polygon(0 0, calc(100% - 14px) 0, 100% 14px, 100% 100%, 14px 100%, 0 calc(100% - 14px));
}
.msg-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    margin-bottom: 5px;
}
.sender-name {
    font-size: 12px;
    font-weight: 700;
    color: #7dd3fc;
}
.msg.me .sender-name {
    color: #f0abfc;
}
.msg-img {
    display: block;
    max-width: 100%;
    width: auto;
    max-height: 230px;
    border-radius: 10px;
    margin-top: 6px;
    margin-bottom: 4px;
    object-fit: cover;
    cursor: pointer;
    border: 1px solid rgba(34, 211, 238, 0.45);
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.45);
}
.msg-text {
    display: block;
    font-size: 15px;
    line-height: 1.52;
    white-space: pre-wrap;
    color: #f8fafc;
    margin-top: 4px;
}
.reply-box {
    background: linear-gradient(90deg, rgba(14, 165, 233, 0.34) 0%, rgba(15, 23, 42, 0.72) 100%);
    border-right: 3px solid #22d3ee;
    border-bottom: 1px solid rgba(34, 211, 238, 0.25);
    padding: 7px 10px;
    border-radius: 8px;
    margin-bottom: 8px;
    font-size: 12px;
    color: #e0f2fe;
    display: flex;
    flex-direction: column;
    gap: 2px;
}
.msg.me .reply-box {
    background: linear-gradient(90deg, rgba(192, 132, 252, 0.3) 0%, rgba(24, 14, 42, 0.76) 100%);
    border-right-color: #e879f9;
    border-bottom-color: rgba(232, 121, 249, 0.25);
}
.reply-head {
    display: flex;
    align-items: center;
    gap: 5px;
    color: #bae6fd;
    font-weight: 700;
    font-size: 11.5px;
}
.msg.me .reply-head { color: #f5d0fe; }
.reply-snippet {
    color: #f1f5f9;
    white-space: pre-wrap;
    overflow: hidden;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
}
.del-btn {
    background: rgba(15, 23, 42, 0.8);
    color: #cbd5e1;
    border: 1px solid rgba(148, 163, 184, 0.35);
    border-radius: 7px;
    padding: 2px 6px;
    font-size: 11.5px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition: transform 0.15s ease, background 0.15s ease;
}
.del-btn:hover {
    background: rgba(220, 38, 38, 0.25);
    color: #fecaca;
    border-color: rgba(248, 113, 113, 0.6);
    transform: scale(1.06);
}
.time {
    display: block;
    font-size: 11px;
    color: rgba(203, 213, 225, 0.88);
    margin-top: 5px;
    text-align: right;
    direction: ltr;
}

#reply-bar, #img-preview-bar {
    display: none;
    justify-content: space-between;
    align-items: center;
    background: rgba(10, 18, 36, 0.96);
    border-top: 1px solid rgba(34, 211, 238, 0.35);
    border-right: 4px solid #22d3ee;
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
    color: #e0f2fe;
}
#reply-preview b { color: #22d3ee; }
.img-thumb-wrap {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    flex: 1;
}
#img-draft-thumb {
    width: 44px;
    height: 44px;
    border-radius: 8px;
    object-fit: cover;
    border: 1px solid rgba(34, 211, 238, 0.55);
    flex-shrink: 0;
}
#img-draft-info {
    font-size: 12.5px;
    color: #e0f2fe;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}
.small-cancel-btn {
    background: #172544;
    color: #ffffff;
    border: 1px solid rgba(34, 211, 238, 0.45);
    border-radius: 8px;
    padding: 5px 10px;
    font-size: 12px;
    cursor: pointer;
    flex-shrink: 0;
}

/* Cyber Footer Input */
#foot {
    display: flex;
    gap: 9px;
    padding: 12px 14px;
    background: linear-gradient(180deg, rgba(10, 17, 34, 0.96) 0%, rgba(5, 9, 20, 0.99) 100%);
    border-top: 1.5px solid rgba(168, 85, 247, 0.45);
    align-items: center;
    position: relative;
    z-index: 2;
}
#img-btn {
    border: 1.5px solid rgba(34, 211, 238, 0.75);
    border-radius: 10px;
    clip-path: polygon(8px 0, 100% 0, 100% calc(100% - 8px), calc(100% - 8px) 100%, 0 100%, 0 8px);
    background: rgba(12, 24, 48, 0.9);
    color: #ffffff;
    width: 48px;
    height: 46px;
    font-size: 18px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    flex-shrink: 0;
}
textarea {
    min-width: 0;
    flex: 1;
    padding: 11px 15px;
    border-radius: 10px;
    clip-path: polygon(10px 0, 100% 0, 100% calc(100% - 10px), calc(100% - 10px) 100%, 0 100%, 0 10px);
    border: 1.5px solid rgba(148, 163, 184, 0.45);
    background: rgba(13, 22, 42, 0.92);
    color: #f8fafc;
    font-size: 15px;
    resize: none;
    max-height: 120px;
    font-family: inherit;
    line-height: 1.35;
    outline: none;
}
textarea:focus {
    border-color: #22d3ee;
    box-shadow: 0 0 14px rgba(34, 211, 238, 0.28);
}
#send-btn {
    border: 1.5px solid rgba(165, 243, 252, 0.75);
    border-radius: 10px;
    clip-path: polygon(10px 0, 100% 0, 100% calc(100% - 10px), calc(100% - 10px) 100%, 0 100%, 0 10px);
    background: linear-gradient(135deg, #06b6d4 0%, #9333ea 100%);
    color: #ffffff;
    padding: 0 18px;
    font-size: 14.5px;
    font-weight: 800;
    cursor: pointer;
    height: 46px;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
    box-shadow: 0 0 18px rgba(147, 51, 234, 0.45);
}
#send-btn:active { transform: scale(0.97); }

#lightbox {
    display: none;
    position: fixed;
    inset: 0;
    z-index: 100000;
    background: rgba(6, 9, 18, 0.94);
    align-items: center;
    justify-content: center;
    padding: 18px;
}
#lightbox.open { display: flex; }
#lightbox img {
    max-width: 96vw;
    max-height: 88vh;
    border-radius: 14px;
    border: 1.5px solid rgba(34, 211, 238, 0.55);
}

#auth-screen {
    position: fixed;
    inset: 0;
    background: radial-gradient(circle at top, #122142 0%, #060a14 75%);
    z-index: 99999;
    display: flex;
    justify-content: center;
    align-items: center;
}
.auth-card {
    background: rgba(11, 20, 40, 0.95);
    border: 1.5px solid rgba(34, 211, 238, 0.55);
    box-shadow: 0 0 28px rgba(147, 51, 234, 0.25);
    width: 90%;
    max-width: 350px;
    padding: 25px;
    border-radius: 16px;
    clip-path: polygon(16px 0, 100% 0, 100% calc(100% - 16px), calc(100% - 16px) 100%, 0 100%, 0 16px);
    display: flex;
    flex-direction: column;
    gap: 15px;
    text-align: center;
}
.auth-card input {
    width: 100%;
    text-align: center;
    padding: 12px;
    border-radius: 10px;
    border: 1px solid rgba(34, 211, 238, 0.4);
    background: #070d1b;
    color: white;
    font-size: 16px;
}
.auth-card button {
    border: 1px solid rgba(165, 243, 252, 0.7);
    border-radius: 10px;
    background: linear-gradient(135deg, #06b6d4 0%, #9333ea 100%);
    color: white;
    padding: 12px;
    font-size: 15px;
    font-weight: bold;
    cursor: pointer;
    height: 48px;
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
    <img id="lightbox-img" alt="عرض الصورة">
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
                <span class="title-sub">غرفة محادثة • مشفّر 🔒</span>
            </div>
        </div>
        <span id="online-count">👥 متصلين: 0</span>
    </header>

    <div class="chat-stage">
        <canvas id="bg-canvas"></canvas>
        <img id="bg-photo" alt="خلفية الغرفة">
        <div class="chat-bg-overlay"></div>
        <div id="box"></div>
    </div>

    <div id="reply-bar">
        <div id="reply-preview" dir="auto"></div>
        <button class="small-cancel-btn" onclick="clearReply()">✕</button>
    </div>

    <div id="img-preview-bar">
        <div class="img-thumb-wrap">
            <img id="img-draft-thumb" alt="معاينة">
            <span id="img-draft-info">صورة جاهزة للإرسال</span>
        </div>
        <button class="small-cancel-btn" onclick="clearDraftImage()">✕</button>
    </div>

    <div id="foot">
        <input type="file" id="img-input" accept="image/jpeg,image/png,image/webp,image/jpg" style="display:none" onchange="handleImageSelect(event)">
        <button id="img-btn" type="button" title="إرسال صورة" onclick="pickingImage = true; document.getElementById('img-input').click()">🖼️</button>
        <textarea id="m" dir="auto" rows="1" maxlength="1000" placeholder="اكتب رسالتك..." onkeydown="if(event.key==='Enter' && !event.shiftKey){event.preventDefault(); sendText();}"></textarea>
        <button id="send-btn" onclick="sendText()">إرسال ↗</button>
    </div>
</div>

<script>
let name = '';
let token = '';
let lastData = '';
let loading = false;
let replyingTo = null;
let draftImage = null;
let pickingImage = false;
let blurLockTimer = null;
let introTimer = null;
let hideTimer = null;
let repeatEveryTwoMinTimer = null;
let bgObjectUrl = '';
const TWO_MINUTES_MS = 1 * 60 * 1000;
const MAX_RAW_MB = 15;
const MAX_SIDE = 900;
const JPEG_QUALITY = 0.65;

const box = document.getElementById('box');
const bgCanvas = document.getElementById('bg-canvas');
const bgPhoto = document.getElementById('bg-photo');
const introOverlay = document.getElementById('intro-heart-overlay');

function drawCyberBackground() {
    const rect = bgCanvas.parentElement.getBoundingClientRect();
    const w = Math.max(1, Math.floor(rect.width));
    const h = Math.max(1, Math.floor(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    bgCanvas.width = w * dpr;
    bgCanvas.height = h * dpr;

    const ctx = bgCanvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Sky gradient
    const sky = ctx.createLinearGradient(0, 0, 0, h);
    sky.addColorStop(0, '#071226');
    sky.addColorStop(0.55, '#15183e');
    sky.addColorStop(1, '#220e35');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, w, h);

    // Neon glows
    const g1 = ctx.createRadialGradient(w * 0.72, h * 0.22, 10, w * 0.72, h * 0.22, w * 0.65);
    g1.addColorStop(0, 'rgba(34, 211, 238, 0.26)');
    g1.addColorStop(1, 'rgba(34, 211, 238, 0)');
    ctx.fillStyle = g1;
    ctx.fillRect(0, 0, w, h);

    const g2 = ctx.createRadialGradient(w * 0.24, h * 0.45, 10, w * 0.24, h * 0.45, w * 0.7);
    g2.addColorStop(0, 'rgba(217, 70, 239, 0.24)');
    g2.addColorStop(1, 'rgba(217, 70, 239, 0)');
    ctx.fillStyle = g2;
    ctx.fillRect(0, 0, w, h);

    // Subtle cyber grid
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
    ctx.lineWidth = 1;
    const step = 42;
    for (let x = 0; x <= w; x += step) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.stroke();
    }
    for (let y = 0; y <= h; y += step) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
    }

    // Distant skyline + tower silhouette
    const horizon = h * 0.72;
    ctx.fillStyle = 'rgba(9, 15, 32, 0.88)';
    const cols = 10;
    const colW = w / cols;
    for (let i = 0; i < cols; i++) {
        const bh = 70 + ((i * 53) % 130);
        ctx.fillRect(i * colW, horizon - bh, colW - 4, bh + (h - horizon));
    }

    // Tower silhouette
    const tx = w * 0.66;
    const tw = Math.max(36, w * 0.13);
    const tGrad = ctx.createLinearGradient(tx - tw / 2, 0, tx + tw / 2, 0);
    tGrad.addColorStop(0, '#3a2a2d');
    tGrad.addColorStop(0.5, '#b67d54');
    tGrad.addColorStop(1, '#261824');
    ctx.fillStyle = tGrad;
    ctx.fillRect(tx - tw / 2, horizon - 230, tw, 230);

    ctx.fillStyle = '#2a2c44';
    ctx.beginPath();
    ctx.moveTo(tx - tw * 0.62, horizon - 230);
    ctx.lineTo(tx, horizon - 325);
    ctx.lineTo(tx + tw * 0.62, horizon - 230);
    ctx.closePath();
    ctx.fill();

    // Neon vertical sign on right
    const sx = w - 28;
    ctx.strokeStyle = 'rgba(34, 211, 238, 0.72)';
    ctx.lineWidth = 2;
    ctx.strokeRect(sx - 9, horizon - 250, 18, 175);

    // Wet street reflections
    const road = ctx.createLinearGradient(0, horizon, 0, h);
    road.addColorStop(0, 'rgba(20, 16, 40, 0.88)');
    road.addColorStop(1, 'rgba(5, 7, 15, 0.98)');
    ctx.fillStyle = road;
    ctx.fillRect(0, horizon, w, h - horizon);

    ctx.strokeStyle = 'rgba(236, 72, 153, 0.35)';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(w * 0.45, horizon);
    ctx.lineTo(w * 0.25, h);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(34, 211, 238, 0.35)';
    ctx.beginPath();
    ctx.moveTo(w * 0.58, horizon);
    ctx.lineTo(w * 0.82, h);
    ctx.stroke();
}

window.addEventListener('resize', () => {
    if (token) drawCyberBackground();
});

function loadCustomBackground(activeToken) {
    if (!activeToken) return;
    fetch('/bg', {
        headers: { Authorization: 'Bearer ' + activeToken },
        cache: 'no-store'
    })
        .then(res => res.ok ? res.blob() : null)
        .then(blob => {
            if (!blob || !token) return;
            if (bgObjectUrl) URL.revokeObjectURL(bgObjectUrl);
            bgObjectUrl = URL.createObjectURL(blob);
            bgPhoto.src = bgObjectUrl;
            bgPhoto.style.display = 'block';
        })
        .catch(() => {});
}

function openLightbox(src) {
    const lb = document.getElementById('lightbox');
    const lbImg = document.getElementById('lightbox-img');
    lbImg.src = src;
    lb.classList.add('open');
}

function closeLightbox() {
    const lb = document.getElementById('lightbox');
    lb.classList.remove('open');
    document.getElementById('lightbox-img').removeAttribute('src');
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
        : (msgObj.image ? '📷 صورة' : '');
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

function clearDraftImage() {
    draftImage = null;
    pickingImage = false;
    document.getElementById('img-input').value = '';
    document.getElementById('img-draft-thumb').removeAttribute('src');
    document.getElementById('img-preview-bar').style.display = 'none';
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
    pickingImage = false;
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
        draftImage = result.dataUrl;
        document.getElementById('img-draft-thumb').src = draftImage;
        document.getElementById('img-draft-info').textContent = 'صورة مضغوطة (~' + result.approxKB + ' KB)';
        document.getElementById('img-preview-bar').style.display = 'flex';
    } catch (e) {
        alert('تعذر تجهيز الصورة');
        clearDraftImage();
    }
}

function attachSwipeReply(el, msgObj) {
    let startX = 0;
    let currentX = 0;
    let swiping = false;

    el.addEventListener('touchstart', (e) => {
        if (e.target.closest('.del-btn') || e.target.closest('.msg-img')) return;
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

    if (bgObjectUrl) {
        URL.revokeObjectURL(bgObjectUrl);
        bgObjectUrl = '';
    }
    bgPhoto.removeAttribute('src');
    bgPhoto.style.display = 'none';

    token = '';
    name = '';
    lastData = '';
    pickingImage = false;

    const passInput = document.getElementById('pass-input');
    if (passInput) passInput.value = '';

    stopHeartSchedule();
    clearReply();
    clearDraftImage();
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

        requestAnimationFrame(() => {
            drawCyberBackground();
            loadCustomBackground(token);
        });
        startHeartSchedule();

        lastData = '';
        load();
    } catch (e) {
        error.textContent = 'تعذر الاتصال بالسيرفر';
    }
}

function handleInstantExitGuard() {
    if (!token) return;
    if (pickingImage) return;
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
    if (!token || pickingImage) return;
    clearTimeout(blurLockTimer);
    blurLockTimer = setTimeout(() => {
        if (token && !pickingImage && !document.hasFocus()) {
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
                        openLightbox(d.image);
                    };
                    msg.appendChild(imgEl);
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
    const input = document.getElementById('m');
    const text = input.value.trim();
    const imageToSend = draftImage;

    if (!text && !imageToSend) return;

    const payload = { text, name };
    if (imageToSend) {
        payload.image = imageToSend;
    }
    if (replyingTo) {
        payload.replyTo = replyingTo;
    }

    input.value = '';
    clearReply();
    clearDraftImage();

    try {
        await api('/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        load();
    } catch (e) {
        alert('تعذر إرسال الرسالة');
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

    if (!safeText && !safeImage) {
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
        replyTo: safeReply,
        timestamp: now,
        time: new Date(now).toLocaleTimeString('ar-IQ', {
            hour: '2-digit',
            minute: '2-digit'
        })
    });

    if (messages.length > MAX_MESSAGES) {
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

    messages.splice(index, 1);
    saveMessages();
    res.json({ status: 'deleted' });
});

app.listen(PORT, '0.0.0.0', () => {
    console.log('Chat server running on port ' + PORT);
});
