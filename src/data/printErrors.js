// Print error code → the sentence staff see in the toast. Shared by the
// print screen and the Stickers page's one-tap prints (2026-12-22).
export function printErrorToHuman(code, isEs) {
    const map = {
        no_printer_configured: isEs
            ? '⚠ Configura una impresora primero'
            : '⚠ No printer configured yet',
        printer_disabled: isEs
            ? '⚠ La impresora está deshabilitada'
            : '⚠ Printer is disabled',
        'printer timeout': isEs
            ? '⚠ La impresora no respondió. ¿Está encendida y en la misma red Wi-Fi?'
            : '⚠ Printer did not respond. Powered on + same Wi-Fi?',
        printer_rejected: isEs
            ? '⚠ La impresora rechazó el trabajo. Revisa el papel.'
            : '⚠ Printer rejected the job. Check paper / cover / status.',
    };
    if (map[code]) return map[code];
    // Epson connect retries ran out (Android / iOS wording) — same advice.
    if (/failed to connect to|could not connect to the server/i.test(String(code || ''))) return map['printer timeout'];
    return isEs
        ? `⚠ Impresión falló: ${code}`
        : `⚠ Print failed: ${code}`;
}
