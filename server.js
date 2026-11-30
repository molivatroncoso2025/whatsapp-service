/**
 * Servicio WhatsApp QR para ERP (Baileys Multi-Device)
 * Permite vincular un número de WhatsApp mediante código QR desde la pestaña
 * "CONFIGURACIÓN DEL SISTEMA ERP" y enviar cotizaciones en PDF.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const pino = require('pino');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
} = require('@whiskeysockets/baileys');

const PORT = parseInt(process.env.WA_PORT || process.env.PORT || '3088', 10);
const HOST = process.env.WA_HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
const AUTH_DIR = process.env.WA_AUTH_DIR
    ? path.resolve(process.env.WA_AUTH_DIR)
    : path.join(__dirname, 'auth_info');
const API_KEY = (process.env.WA_API_KEY || '').trim();

const logger = pino({ level: 'silent' });

let sock = null;
let state = {
    status: 'disconnected', // disconnected | connecting | qr | connected
    connected: false,
    phone: null,
    name: null,
    qr: null,
    qrDataUrl: null,
    lastError: null,
    updatedAt: new Date().toISOString(),
};
let isStarting = false;
let reconnectTimer = null;
let manualDisconnect = false;

function updateState(patch) {
    state = {
        ...state,
        ...patch,
        updatedAt: new Date().toISOString(),
    };
}

function clearReconnectTimer() {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
}

function hasSavedAuth() {
    try {
        return fs.existsSync(AUTH_DIR) && fs.readdirSync(AUTH_DIR).length > 0;
    } catch {
        return false;
    }
}

function wipeAuthDir() {
    try {
        if (fs.existsSync(AUTH_DIR)) {
            fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        }
    } catch (err) {
        console.error('[WA] Error limpiando auth_info:', err.message);
    }
}

function extractPhoneFromJid(jid) {
    if (!jid) return null;
    const raw = String(jid).split('@')[0].split(':')[0];
    return raw ? '+' + raw : null;
}

/**
 * Normaliza un número de teléfono (por defecto formato Chile +56 si tiene 8-9 dígitos).
 */
function normalizePhone(input) {
    let digits = String(input || '').replace(/[^\d]/g, '');
    if (!digits) return '';
    // Eliminar ceros iniciales (ej: 09...)
    digits = digits.replace(/^0+/, '');
    // Si tiene 9 dígitos y empieza con 9 (móvil Chile: 9XXXXXXXX) -> 569XXXXXXXX
    if (digits.length === 9 && digits.startsWith('9')) {
        digits = '56' + digits;
    } else if (digits.length === 8) {
        // 8 dígitos -> asumir móvil Chile 569XXXXXXXX
        digits = '569' + digits;
    }
    return digits;
}

async function startWhatsApp(forceFresh = false) {
    if (isStarting) return;
    isStarting = true;
    manualDisconnect = false;
    clearReconnectTimer();

    try {
        if (sock) {
            try {
                sock.ev.removeAllListeners();
                sock.end(undefined);
            } catch {}
            sock = null;
        }

        if (forceFresh) {
            wipeAuthDir();
        }

        fs.mkdirSync(AUTH_DIR, { recursive: true });
        updateState({
            status: 'connecting',
            connected: false,
            qr: null,
            qrDataUrl: null,
            lastError: null,
        });

        const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

        let version;
        try {
            const latest = await fetchLatestBaileysVersion();
            version = latest.version;
        } catch (err) {
            console.warn('[WA] No se pudo obtener versión remota de WA, usando versión por defecto.');
        }

        sock = makeWASocket({
            ...(version ? { version } : {}),
            auth: {
                creds: authState.creds,
                keys: makeCacheableSignalKeyStore(authState.keys, logger),
            },
            logger,
            printQRInTerminal: false,
            browser: ['ERP Cotizaciones', 'Chrome', '120.0.0'],
            syncFullHistory: false,
            markOnlineOnConnect: false,
            connectTimeoutMs: 60000,
        });

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                try {
                    const qrDataUrl = await QRCode.toDataURL(qr, {
                        width: 300,
                        margin: 2,
                        color: { dark: '#0f172a', light: '#ffffff' },
                    });
                    updateState({
                        status: 'qr',
                        connected: false,
                        qr,
                        qrDataUrl,
                        lastError: null,
                    });
                    console.log('[WA] Nuevo código QR generado. Esperando escaneo...');
                } catch (err) {
                    updateState({ lastError: 'Error generando imagen QR: ' + err.message });
                }
            }

            if (connection === 'open') {
                const user = sock?.user || {};
                const phone = extractPhoneFromJid(user.id);
                const name = user.name || user.verifiedName || 'WhatsApp Conectado';
                updateState({
                    status: 'connected',
                    connected: true,
                    phone,
                    name,
                    qr: null,
                    qrDataUrl: null,
                    lastError: null,
                });
                console.log(`[WA] Conectado correctamente como ${name} (${phone})`);
            }

            if (connection === 'close') {
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const reasonMsg = lastDisconnect?.error?.message || 'Conexión cerrada';
                const loggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;

                console.log(`[WA] Conexión cerrada. Código: ${statusCode || 'N/A'} - ${reasonMsg}`);

                if (manualDisconnect) {
                    updateState({
                        status: 'disconnected',
                        connected: false,
                        phone: null,
                        name: null,
                        qr: null,
                        qrDataUrl: null,
                        lastError: null,
                    });
                    return;
                }

                if (loggedOut) {
                    wipeAuthDir();
                    updateState({
                        status: 'disconnected',
                        connected: false,
                        phone: null,
                        name: null,
                        qr: null,
                        qrDataUrl: null,
                        lastError: 'Sesión cerrada desde WhatsApp. Escanea el código QR nuevamente.',
                    });
                    return;
                }

                // Reconexión automática para caídas temporales o restartRequired (515)
                updateState({
                    status: 'connecting',
                    connected: false,
                    lastError: statusCode === DisconnectReason.restartRequired ? null : reasonMsg,
                });
                clearReconnectTimer();
                reconnectTimer = setTimeout(() => {
                    startWhatsApp(false);
                }, 2500);
            }
        });
    } catch (err) {
        console.error('[WA] Error iniciando WhatsApp:', err);
        updateState({
            status: 'disconnected',
            connected: false,
            qr: null,
            qrDataUrl: null,
            lastError: err.message || 'Error desconocido al conectar',
        });
    } finally {
        isStarting = false;
    }
}

async function disconnectWhatsApp() {
    manualDisconnect = true;
    clearReconnectTimer();
    if (sock) {
        try {
            await sock.logout();
        } catch {}
        try {
            sock.ev.removeAllListeners();
            sock.end(undefined);
        } catch {}
        sock = null;
    }
    wipeAuthDir();
    updateState({
        status: 'disconnected',
        connected: false,
        phone: null,
        name: null,
        qr: null,
        qrDataUrl: null,
        lastError: null,
    });
}

function sendJson(res, statusCode, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-WA-Key',
    });
    res.end(body);
}

function readJsonBody(req, maxBytes = 25 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        req.on('data', (chunk) => {
            total += chunk.length;
            if (total > maxBytes) {
                reject(new Error('El archivo PDF excede el tamaño máximo permitido (25 MB)'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (!chunks.length) return resolve({});
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch {
                reject(new Error('JSON inválido'));
            }
        });
        req.on('error', reject);
    });
}

const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
        res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, X-WA-Key',
        });
        return res.end();
    }

    const url = new URL(req.url, `http://${HOST}:${PORT}`);
    const pathname = url.pathname;

    // Healthcheck público para Railway/Render (sin datos sensibles)
    if (req.method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, { success: true, ok: true, serviceOnline: true });
    }

    // Validación opcional de API Key cuando WA_API_KEY está configurada en producción
    if (API_KEY) {
        const sentKey = String(req.headers['x-wa-key'] || '').trim();
        if (sentKey !== API_KEY) {
            return sendJson(res, 401, {
                success: false,
                serviceOnline: true,
                error: 'No autorizado: la Clave API (WA_API_KEY) no coincide.',
            });
        }
    }

    try {
        if (req.method === 'GET' && pathname === '/status') {
            return sendJson(res, 200, {
                success: true,
                serviceOnline: true,
                ...state,
            });
        }

        if (req.method === 'POST' && pathname === '/connect') {
            const body = await readJsonBody(req).catch(() => ({}));
            const forceFresh = !!body.fresh;
            if (!state.connected || forceFresh) {
                startWhatsApp(forceFresh);
            }
            return sendJson(res, 200, {
                success: true,
                message: 'Conexión iniciada. Esperando código QR o sesión...',
                ...state,
            });
        }

        if (req.method === 'POST' && pathname === '/disconnect') {
            await disconnectWhatsApp();
            return sendJson(res, 200, {
                success: true,
                message: 'WhatsApp desconectado y sesión eliminada',
                ...state,
            });
        }

        if (req.method === 'POST' && pathname === '/send-pdf') {
            if (!state.connected || !sock) {
                return sendJson(res, 409, {
                    success: false,
                    error: 'WhatsApp no está conectado. Escanea el código QR en Configuración del Sistema ERP > WhatsApp QR.',
                });
            }

            const body = await readJsonBody(req);
            const rawPhone = body.phone || '';
            const pdfBase64 = body.pdf_base64 || '';
            const filename = body.filename || 'Cotizacion.pdf';
            const caption = body.caption || '';

            const normalized = normalizePhone(rawPhone);
            if (!normalized || normalized.length < 10) {
                return sendJson(res, 400, {
                    success: false,
                    error: 'Número de teléfono inválido. Incluye código de país (ej: +56 9 1234 5678).',
                });
            }

            if (!pdfBase64) {
                return sendJson(res, 400, {
                    success: false,
                    error: 'No se recibió el archivo PDF en base64.',
                });
            }

            // Verificar si el número existe en WhatsApp para obtener el JID exacto
            let targetJid = `${normalized}@s.whatsapp.net`;
            try {
                const results = await sock.onWhatsApp(normalized);
                if (Array.isArray(results) && results.length > 0) {
                    if (!results[0].exists) {
                        return sendJson(res, 400, {
                            success: false,
                            error: `El número +${normalized} no parece tener WhatsApp activo.`,
                        });
                    }
                    targetJid = results[0].jid;
                }
            } catch (checkErr) {
                console.warn('[WA] Advertencia al verificar onWhatsApp:', checkErr.message);
            }

            const cleanBase64 = pdfBase64.includes(',') ? pdfBase64.split(',')[1] : pdfBase64;
            const pdfBuffer = Buffer.from(cleanBase64, 'base64');
            if (!pdfBuffer.length) {
                return sendJson(res, 400, {
                    success: false,
                    error: 'El contenido del PDF es inválido o está vacío.',
                });
            }

            const sent = await sock.sendMessage(targetJid, {
                document: pdfBuffer,
                mimetype: 'application/pdf',
                fileName: filename,
                caption: caption || undefined,
            });

            return sendJson(res, 200, {
                success: true,
                message: 'Cotización PDF enviada por WhatsApp correctamente',
                recipient: '+' + normalized,
                jid: targetJid,
                messageId: sent?.key?.id || null,
            });
        }

        return sendJson(res, 404, { success: false, error: 'Ruta no encontrada' });
    } catch (err) {
        console.error('[WA] Error en petición:', err);
        return sendJson(res, 500, {
            success: false,
            error: err.message || 'Error interno del servicio WhatsApp',
        });
    }
});

server.listen(PORT, HOST, () => {
    console.log(`[WA] Servicio WhatsApp ERP escuchando en http://${HOST}:${PORT}`);
    // Si ya existe una sesión guardada, reconectar automáticamente al iniciar
    if (hasSavedAuth()) {
        console.log('[WA] Sesión guardada detectada. Reconectando automáticamente...');
        startWhatsApp(false);
    }
});

process.on('SIGINT', () => {
    clearReconnectTimer();
    server.close(() => process.exit(0));
});
process.on('SIGTERM', () => {
    clearReconnectTimer();
    server.close(() => process.exit(0));
});

