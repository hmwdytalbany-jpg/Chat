const express = require('express');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const app = express();

const PORT = process.env.PORT || 3000;
const ROOM_PASSWORD = process.env.ROOM_PASSWORD || 'al';
const DATA_FILE = path.join(__dirname, 'messages.json');
const UPLOADS_DIR = path.join(__dirname, 'uploads');

const MAX_AGE = 24 * 60 * 60 * 1000;
const MAX_MESSAGES = 25;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB للصورة الأصلية

if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

app.use(express.json({ limit: '1mb' }));
app.use(express.text({ type: '*/*', limit: '64kb' }));

const sessions = new Map();
const activeUsers = new Map();

function loadMessages() {
    try {
        if (fs.existsSync(DATA_FILE)) {
            const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
            return Array.isArray(data) ? data : [];
        }
    } catch (err) {
        console.log('Error loading messages:', err.message);
    }
    return [];
}

let messages = loadMessages();

function saveMessages() {
    try {
        fs.writeFileSync(DATA_FILE, JSON.stringify(messages, null, 2), 'utf8');
    } catch (err) {
        console.log('Save error:', err.message);
    }
}

function deleteUploadIfUnused(imageUrl) {
    if (!imageUrl || typeof imageUrl !== 'string') return;
    const match = imageUrl.match(/^\/uploads\/([a-f0-9]+\.(jpg|jpeg|png|webp|gif))$/i);
    if (!match) return;
    const fileName = match[1];
    const stillUsed = messages.some(m => m.image === imageUrl);
    if (!stillUsed) {
        const filePath = path.join(UPLOADS_DIR, fileName);
        fs.unlink(filePath, () => {});
    }
}

function cleanMessages() {
    const now = Date.now();
    const oldLength = messages.length;
    const removed = messages.filter(msg => !msg.timestamp || now - msg.timestamp >= MAX_AGE);
    messages = messages.filter(msg => msg.timestamp && now - msg.timestamp < MAX_AGE);

    if (messages.length !== oldLength) {
        saveMessages();
        for (const r of removed) {
            deleteUploadIfUnused(r.image);
        }
    }
}

cleanMessages();
setInterval(cleanMessages, 60 * 1000);

setInterval(() => {
    const now = Date.now();
    for (let [token, lastActive] of activeUsers.entries()) {
        if (now - lastActive > 4000) {
            activeUsers.delete(token);
        }
    }
}, 2000);

function revokeToken(rawToken) {
    if (!rawToken || typeof rawToken !== 'string') return;
    const cleanToken = rawToken.startsWith('Bearer ') ? rawToken.slice(7).trim() : rawToken.trim();
    if (!cleanToken) return;
    sessions.delete(cleanToken);
    activeUsers.delete(cleanToken);
}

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

// خدمة الصور الأصلية فقط للمستخدمين المسجلين
app.get('/uploads/:file', auth, (req, res) => {
    const file = path.basename(req.params.file);
    if (!/^[a-f0-9]+\.(jpg|jpeg|png|webp|gif)$/i.test(file)) {
        return res.status(400).end();
    }
    const fullPath = path.join(UPLOADS_DIR, file);
    if (!fs.existsSync(fullPath)) {
        return res.status(404).end();
    }
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(fullPath);
});

// رفع الصورة الأصلية كملف خام بدون ضغط
app.post(
    '/upload',
    auth,
    express.raw({ type: ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif'], limit: '25mb' }),
    (req, res) => {
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
            return res.status(400).json({ error: 'Empty image' });
        }
        if (req.body.length > MAX_UPLOAD_BYTES) {
            return res.status(413).json({ error: 'Image too large' });
        }

        const ct = String(req.headers['content-type'] || '').toLowerCase();
        let ext = 'jpg';
        if (ct.includes('png')) ext = 'png';
        else if (ct.includes('webp')) ext = 'webp';
        else if (ct.includes('gif')) ext = 'gif';
        else if (ct.includes('jpeg') || ct.includes('jpg')) ext = 'jpg';

        const fileName = crypto.randomBytes(12).toString('hex') + '.' + ext;
        const fullPath = path.join(UPLOADS_DIR, fileName);

        fs.writeFile(fullPath, req.body, (err) => {
            if (err) {
                return res.status(500).json({ error: 'Save failed' });
            }
            res.json({ url: '/uploads/' + fileName, size: req.body.length });
        });
    }
);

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
    sessions.set(token, { name, expires: Date.now() + 24 * 60 * 60 * 1000 });
    activeUsers.set(token, Date.now());
    res.json({ token, name });
});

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

app.get('/online', auth, (req, res) => {
    res.json({ count: activeUsers.size });
});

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
    display: flex;
    justify-content: space-between;
    align-items: center;
}
.header-title { display: flex; align-items: center; gap: 10px; }
.status-dot { width: 11px; height: 11px; border-radius: 50%; background: #22c55e; }
.title-text { display: flex; flex-direction: column; align-items: flex-start; line-height: 1.25; }
.title-main { color: #ffffff; font-weight: 800; font-size: 16px; }
.title-sub { color: #e879f9; font-size: 12px; font-weight: 600; }
#online-count {
    font-size: 12.5px;
    background: rgba(15, 23, 42, 0.75);
    border: 1.5px solid #22d3ee;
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
    background: #090612;
}
.msg {
    background: linear-gradient(155deg, rgba(30, 58, 138, 0.58) 0%, rgba(39, 24, 82, 0.86) 100%);
    border: 1.5px solid #22d3ee;
    padding: 13px 15px;
    border-radius: 18px;
    max-width: 82%;
    min-width: 120px;
    align-self: flex-end;
    overflow-wrap: anywhere;
}
.msg.me {
    align-self: flex-start;
    background: linear-gradient(155deg, rgba(162, 28, 175, 0.52) 0%, rgba(112, 26, 117, 0.78) 100%);
    border: 1.5px solid #e879f9;
}
.msg-top { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 5px; }
.sender-name { font-size: 12.5px; font-weight: 700; color: #bae6fd; }
.msg-img {
    display: block;
    max-width: 100%;
    max-height: 300px;
    border-radius: 14px;
    margin-top: 6px;
    object-fit: contain;
    cursor: pointer;
    border: 1px solid rgba(255, 255, 255, 0.25);
}
.msg-text { font-size: 15.5px; line-height: 1.5; white-space: pre-wrap; color: #ffffff; margin-top: 4px; }
.reply-box {
    background: rgba(15, 10, 32, 0.56);
    border-right: 3px solid #f472b6;
    padding: 7px 10px;
    border-radius: 10px;
    margin-bottom: 8px;
    font-size: 12.5px;
}
.del-btn {
    background: #f1f5f9;
    color: #334155;
    border: none;
    border-radius: 8px;
    padding: 3px 7px;
    font-size: 12px;
    cursor: pointer;
}
.time { display: block; font-size: 11px; color: rgba(255,255,255,0.85); margin-top: 6px; text-align: left; }
#reply-bar, #img-preview-bar {
    display: none;
    justify-content: space-between;
    align-items: center;
    background: #140b24;
    border-top: 1px solid rgba(34, 211, 238, 0.3);
    padding: 9px 14px;
    gap: 10px;
    font-size: 13px;
}
.img-thumb-wrap { display: flex; align-items: center; gap: 10px; min-width: 0; flex: 1; }
#img-draft-thumb { width: 44px; height: 44px; border-radius: 10px; object-fit: cover; }
.small-cancel-btn { background: #271342; color: #fff; border: none; border-radius: 8px; padding: 5px 10px; cursor: pointer; }
#foot {
    display: flex;
    gap: 9px;
    padding: 12px 14px;
    background: #090512;
    border-top: 1px solid rgba(148, 163, 184, 0.16);
    align-items: center;
}
#img-btn {
    border: 1.5px solid #22d3ee;
    border-radius: 16px;
    background: rgba(15, 23, 42, 0.85);
    color: #fff;
    width: 48px;
    height: 46px;
    font-size: 18px;
    cursor: pointer;
}
textarea {
    min-width: 0;
    flex: 1;
    padding: 11px 16px;
    border-radius: 999px;
    border: 1.5px solid #22d3ee;
    background: rgba(15, 23, 42, 0.72);
    color: #fff;
    font-size: 15px;
    resize: none;
    max-height: 120px;
    outline: none;
}
#send-btn {
    border: 1.5px solid #f5d0fe;
    border-radius: 999px;
    background: linear-gradient(135deg, #ec4899 0%, #c026d3 100%);
    color: #fff;
    padding: 0 16px;
    height: 46px;
    font-weight: 700;
    cursor: pointer;
}
#lightbox {
    display: none;
    position: fixed;
    inset: 0;
    z-index: 100000;
    background: rgba(8, 4, 14, 0.94);
    align-items: center;
    justify-content: center;
    padding: 18px;
}
#lightbox.open { display: flex; }
#lightbox img { max-width: 96vw; max-height: 90vh; border-radius: 12px; }
#auth-screen {
    position: fixed;
    inset: 0;
    background: #090612;
    z-index: 99999;
    display: flex;
    justify-content: center;
    align-items: center;
}
.auth-card {
    background: rgba(20, 10, 36, 0.95);
    border: 1.5px solid rgba(34, 211, 238, 0.45);
    width: 90%;
    max-width: 350px;
    padding: 25px;
    border-radius: 20px;
    display: flex;
    flex-direction: column;
    gap: 15px;
    text-align: center;
}
.auth-card input, .auth-card button {
    width: 100%;
    padding: 12px;
    border-radius: 12px;
    font-size: 15px;
}
.auth-card input { border: 1px solid rgba(34, 211, 238, 0.35); background: #0d0718; color: #fff; text-align: center; }
.auth-card button { border: none; background: #ec4899; color: #fff; font-weight: bold; cursor: pointer; }
#chat-container { display: none; flex-direction: column; height: 100dvh; }
</style>
</head>
<body>

<div id="lightbox" onclick="closeLightbox()"><img id="lightbox-img" alt="عرض الصورة"></div>

<div id="auth-screen">
    <div class="auth-card">
        <h3>🎁🎉 상품은 여기에서</h3>
        <input id="pass-input" type="password" placeholder="비밀번호" autocomplete="off">
        <input id="name-input" type="text" maxlength="20" placeholder="여권" autocomplete="off">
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

    <div id="img-preview-bar">
        <div class="img-thumb-wrap">
            <img id="img-draft-thumb" alt="معاينة">
            <span id="img-draft-info">ملف أصلي جاهز للإرسال</span>
        </div>
        <button class="small-cancel-btn" onclick="clearDraftImage()">✕</button>
    </div>

    <div id="foot">
        <input type="file" id="img-input" accept="image/jpeg,image/png,image/webp,image/gif,image/jpg" style="display:none" onchange="handleImageSelect(event)">
        <button id="img-btn" type="button" onclick="pickingImage = true; document.getElementById('img-input').click()">🖼️</button>
        <textarea id="m" dir="auto" rows="1" maxlength="1000" placeholder="اكتب رسالتك..." onkeydown="if(event.key==='Enter' && !event.shiftKey){event.preventDefault(); sendText();}"></textarea>
        <button id="send-btn" onclick="sendText()">➤ إرسال</button>
    </div>
</div>

<script>
let name = '';
let token = '';
let lastData = '';
let loading = false;
let replyingTo = null;
let draftFile = null;
let draftPreviewUrl = '';
let pickingImage = false;
let blurLockTimer = null;
const MAX_RAW_MB = 25;

const box = document.getElementById('box');
const blobCache = new Map();

function openLightbox(src) {
    const lb = document.getElementById('lightbox');
    const lbImg = document.getElementById('lightbox-img');
    lbImg.src = src;
    lb.classList.add('open');
}

function closeLightbox() {
    document.getElementById('lightbox').classList.remove('open');
    document.getElementById('lightbox-img').removeAttribute('src');
}

function setReply(msgObj) {
    const previewText = msgObj.text ? String(msgObj.text).slice(0, 80) : (msgObj.image ? '📷 صورة' : '');
    replyingTo = { name: msgObj.name, text: previewText };
    const preview = document.getElementById('reply-preview');
    preview.textContent = '↩ رد على ' + replyingTo.name + ': ' + replyingTo.text;
    document.getElementById('reply-bar').style.display = 'flex';
    document.getElementById('m').focus();
}

function clearReply() {
    replyingTo = null;
    document.getElementById('reply-preview').textContent = '';
    document.getElementById('reply-bar').style.display = 'none';
}

function clearDraftImage() {
    draftFile = null;
    pickingImage = false;
    if (draftPreviewUrl) {
        URL.revokeObjectURL(draftPreviewUrl);
        draftPreviewUrl = '';
    }
    document.getElementById('img-input').value = '';
    document.getElementById('img-draft-thumb').removeAttribute('src');
    document.getElementById('img-preview-bar').style.display = 'none';
}

function handleImageSelect(event) {
    const file = event.target.files && event.target.files[0];
    pickingImage = false;
    if (!file) return;

    const allowed = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif'];
    if (!allowed.includes(file.type)) {
        alert('الصيغ المدعومة: JPG, PNG, WEBP, GIF');
        event.target.value = '';
        return;
    }
    if (file.size > MAX_RAW_MB * 1024 * 1024) {
        alert('حجم الصورة أكبر من ' + MAX_RAW_MB + ' MB');
        event.target.value = '';
        return;
    }

    if (draftPreviewUrl) URL.revokeObjectURL(draftPreviewUrl);
    draftFile = file;
    draftPreviewUrl = URL.createObjectURL(file);

    const mb = (file.size / (1024 * 1024)).toFixed(2);
    document.getElementById('img-draft-thumb').src = draftPreviewUrl;
    document.getElementById('img-draft-info').textContent = 'ملف أصلي بدون ضغط (' + mb + ' MB)';
    document.getElementById('img-preview-bar').style.display = 'flex';
}

function notifyServerLock(activeToken) {
    if (!activeToken) return;
    fetch('/logout', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + activeToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: activeToken }),
        keepalive: true
    }).catch(() => {});
}

function lockScreen() {
    clearTimeout(blurLockTimer);
    const currentToken = token;
    token = '';
    name = '';
    lastData = '';
    pickingImage = false;

    for (const url of blobCache.values()) URL.revokeObjectURL(url);
    blobCache.clear();

    clearReply();
    clearDraftImage();
    closeLightbox();
    box.replaceChildren();
    document.getElementById('online-count').textContent = '👥 متصلين: 0';
    document.getElementById('chat-container').style.display = 'none';
    document.getElementById('auth-screen').style.display = 'flex';

    if (currentToken) notifyServerLock(currentToken);
}
lockScreen();

async function api(url, options = {}) {
    if (!token) throw new Error('Locked');
    options.headers = { ...(options.headers || {}), Authorization: 'Bearer ' + token };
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
        const res = await fetch('/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password, name: enteredName })
        });
        const data = await res.json();
        if (!res.ok) {
            error.textContent = 'كلمة المرور غير صحيحة';
            return;
        }
        passInput.value = '';
        token = data.token;
        name = data.name;
        document.getElementById('auth-screen').style.display = 'none';
        document.getElementById('chat-container').style.display = 'flex';
        lastData = '';
        load();
    } catch (_) {
        error.textContent = 'تعذر الاتصال بالسيرفر';
    }
}

document.addEventListener('visibilitychange', () => {
    if (document.hidden && token && !pickingImage) lockScreen();
});
window.addEventListener('pagehide', () => {
    if (token && !pickingImage) lockScreen();
});

async function fetchAuthImageBlobUrl(uploadPath) {
    if (blobCache.has(uploadPath)) return blobCache.get(uploadPath);
    const res = await api(uploadPath, { cache: 'no-store' });
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    blobCache.set(uploadPath, url);
    return url;
}

async function deleteMsg(id) {
    try {
        await api('/delete/' + encodeURIComponent(id), { method: 'DELETE' });
        lastData = '';
        load();
    } catch (_) {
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

            for (const d of data) {
                const isMe = d.name === name;
                const msg = document.createElement('div');
                msg.className = 'msg' + (isMe ? ' me' : '');

                if (d.replyTo && d.replyTo.name) {
                    const rBox = document.createElement('div');
                    rBox.className = 'reply-box';
                    rBox.textContent = '↩ رد على ' + d.replyTo.name + ': ' + (d.replyTo.text || '');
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
                    delBtn.textContent = '🗑️';
                    delBtn.onclick = () => deleteMsg(d.id);
                    top.appendChild(delBtn);
                }
                msg.appendChild(top);

                if (d.image) {
                    const imgEl = document.createElement('img');
                    imgEl.className = 'msg-img';
                    imgEl.alt = 'صورة مرسلة';
                    fetchAuthImageBlobUrl(d.image).then(blobUrl => {
                        imgEl.src = blobUrl;
                        imgEl.onclick = (e) => { e.stopPropagation(); openLightbox(blobUrl); };
                    }).catch(() => {});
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

                msg.ondblclick = () => setReply(d);
                box.appendChild(msg);
            }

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
    const fileToSend = draftFile;

    if (!text && !fileToSend) return;

    let imageUrl = null;
    try {
        if (fileToSend) {
            const upRes = await api('/upload', {
                method: 'POST',
                headers: { 'Content-Type': fileToSend.type },
                body: fileToSend
            });
            const upData = await upRes.json();
            imageUrl = upData.url;
        }

        const payload = { text, name, image: imageUrl };
        if (replyingTo) payload.replyTo = replyingTo;

        input.value = '';
        clearReply();
        clearDraftImage();

        await api('/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        load();
    } catch (_) {
        alert('تعذر إرسال الرسالة');
    }
}
</script>
</body>
</html>`);
});

app.get('/messages', auth, (req, res) => {
    cleanMessages();
    res.setHeader('Cache-Control', 'no-store');
    res.json(messages);
});

app.post('/send', auth, (req, res) => {
    const safeText = typeof req.body.text === 'string' ? req.body.text.trim().slice(0, 1000) : '';
    const rawImg = typeof req.body.image === 'string' ? req.body.image.trim() : '';
    const safeImage = /^\/uploads\/[a-f0-9]+\.(jpg|jpeg|png|webp|gif)$/i.test(rawImg) ? rawImg : null;

    if (!safeText && !safeImage) {
        return res.status(400).json({ error: 'Empty message' });
    }

    let safeReply = null;
    if (req.body.replyTo && typeof req.body.replyTo === 'object') {
        const rName = String(req.body.replyTo.name || '').trim().slice(0, 20);
        const rText = String(req.body.replyTo.text || '').trim().slice(0, 80);
        if (rName && rText) safeReply = { name: rName, text: rText };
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
        time: new Date(now).toLocaleTimeString('ar-IQ', { hour: '2-digit', minute: '2-digit' })
    });

    if (messages.length > MAX_MESSAGES) {
        const overflow = messages.slice(0, messages.length - MAX_MESSAGES);
        messages = messages.slice(-MAX_MESSAGES);
        for (const oldMsg of overflow) deleteUploadIfUnused(oldMsg.image);
    }

    saveMessages();
    res.json({ status: 'ok' });
});

app.delete('/delete/:id', auth, (req, res) => {
    const msgId = req.params.id;
    const index = messages.findIndex(m => m.id === msgId);
    if (index === -1) return res.status(404).json({ error: 'Message not found' });
    if (messages[index].name !== req.userName) return res.status(403).json({ error: 'Forbidden' });

    const [removed] = messages.splice(index, 1);
    saveMessages();
    deleteUploadIfUnused(removed.image);
    res.json({ status: 'deleted' });
});

app.listen(PORT, '0.0.0.0', () => {
    console.log('Chat server running on port ' + PORT);
});
