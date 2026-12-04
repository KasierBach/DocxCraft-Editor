export const API_PORT = process.env.DOCXCRAFT_E2E_API_PORT ?? '4175';
export const API_ORIGIN = `http://127.0.0.1:${API_PORT}`;
export const WEB_PORT = Number(process.env.DOCXCRAFT_E2E_WEB_PORT ?? '5136');
if (!Number.isInteger(WEB_PORT) || WEB_PORT < 1 || WEB_PORT > 65535) {
  throw new Error('DOCXCRAFT_E2E_WEB_PORT must be an integer between 1 and 65535.');
}
export const WEB_ORIGIN = `http://127.0.0.1:${WEB_PORT}`;
