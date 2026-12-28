// Toast Help — manager how-to manual for the Toast POS TERMINALS (Andrew
// 2026-12-28): "a manual / resource page that managers can use to search how
// to's … manager level permissions in the toast pos terminals only. it will
// not contain anything backend and dashboard."
//
// SCOPE RULE: only things a manager can do standing at a Toast terminal /
// handheld / printer. Anything that needs Toast Web (menu setup, printer
// routing, permissions, reports) is ONE line: "ask the owner".
//
// source: 'manual' = taken from DD Mau's own manager manual ("Quick Order
// manager manual", Dec 2026 fast-casual edition, 29 pages; `page` = its page
// number, `perm` = the Toast permission number from its p.21). 'starter' =
// general Toast steps the manual doesn't cover yet (button names can differ
// a little by Toast version, so the page says so). When a new manual edition
// comes, rewrite the 'manual' articles in place and bump MANUAL_EDITION.
//
// Optional fields: path [en,es] (button path shown up top), say [en,es]
// (what to tell the guest), tips [[en,es]], warn [en,es].
//
// Each text field is [english, spanish]. Repo is PUBLIC: never put manager
// passcodes, card numbers or Wi-Fi passwords in here.

export const MANUAL_CATEGORIES = [
    { id: 'counter',     icon: '🛎', en: 'Counter, expo & the rush',      es: 'Mostrador, expo y la hora pico' },
    { id: 'guest',       icon: '🙋', en: 'Complaints & safety',           es: 'Quejas y seguridad' },
    { id: 'printers',    icon: '🖨', en: 'Printers & tickets',            es: 'Impresoras y tickets' },
    { id: 'checks',      icon: '🧾', en: 'Find & change orders',          es: 'Buscar y cambiar órdenes' },
    { id: 'corrections', icon: '✏️', en: 'Voids, remakes & cancels',      es: 'Anulaciones, rehacer y cancelar' },
    { id: 'refunds',     icon: '↩️', en: 'Refunds',                       es: 'Reembolsos' },
    { id: 'payments',    icon: '💳', en: 'Payments & tips',               es: 'Pagos y propinas' },
    { id: 'discounts',   icon: '🏷', en: 'Discounts, comps & tax',        es: 'Descuentos, cortesías e impuestos' },
    { id: 'giftcards',   icon: '🎁', en: 'Gift cards & rewards',          es: 'Tarjetas de regalo y recompensas' },
    { id: 'online',      icon: '🛍', en: 'Pickup, phone & delivery',      es: 'Para recoger, teléfono y entregas' },
    { id: 'catering',    icon: '🎉', en: 'Catering',                      es: 'Catering' },
    { id: 'menu',        icon: '🚫', en: '86 & menu buttons',             es: '86 y botones del menú' },
    { id: 'devices',     icon: '📶', en: 'Offline, terminals & readers',  es: 'Sin internet, terminales y lectores' },
    { id: 'cash',        icon: '💵', en: 'Cash drawer',                   es: 'Caja de efectivo' },
    { id: 'staff',       icon: '🔑', en: 'Access, passcodes & time clock', es: 'Acceso, códigos y reloj checador' },
];

// Shown on articles not taken from the DD Mau manual.
export const STARTER_NOTE = [
    'Not in the DD Mau manual yet — general Toast steps; a button may be named a little differently.',
    'Todavía no está en el manual de DD Mau — pasos generales de Toast; un botón puede llamarse un poco diferente.',
];
export const OWNER_LINE = [
    'Anything set up in Toast Web (menu setup, printer routing, permissions, reports) — tell the owner.',
    'Lo que se configura en Toast Web (menú, impresoras, permisos, reportes) — avísale al dueño.',
];
export const MANUAL_EDITION = 'Quick Order manager manual · Dec 2026';

export const MANUAL_ARTICLES = [
    // ── COUNTER, EXPO & THE RUSH (fast-casual pages 22–29) ──────────────
    {
        id: 'walk-in-order', cat: 'counter', source: 'manual', page: 22, perm: '1.2',
        title: ['Ring a walk-in order (one order, one payment)', 'Marcar una orden en el mostrador (una orden, un pago)'],
        path: ['Quick Order › Dining option › Set tab name › Pay', 'Quick Order › Dining option › Set tab name › Pay'],
        keywords: ['walk in', 'new order', 'ring up', 'quick order', 'tab name', 'for here or to go', 'counter', 'orden nueva', 'marcar', 'para aqui o para llevar', 'mostrador'],
        steps: [
            ['Ask "Is this for here or to go, and what name should we call?"', 'Pregunta "¿Es para aquí o para llevar, y a qué nombre?"'],
            ['Choose Dining option › dine-in or takeout. Tap Set tab name if available and enter the pickup name. (Fixing a name: tap the current name if editable, confirm it and tell expo about the old label.)', 'Escoge Dining option › comer aquí o para llevar. Toca Set tab name si aparece y escribe el nombre. (Para corregir: toca el nombre si se puede editar, confírmalo y avísale a expo de la etiqueta vieja.)'],
            ['Ring each item. Read back the protein, size, changes, extras and total. Confirm special requests with the cook. Allergy concern? Stop and use "Allergy or safety concern".', 'Marca cada platillo. Repite proteína, tamaño, cambios, extras y total. Confirma peticiones especiales con el cocinero. ¿Alergia? Detente y usa "Alergia o problema de seguridad".'],
            ['Tap Pay. Watch for approval, the final balance and the receipt. On takeout and delivery the kitchen can get the ticket BEFORE payment finishes — check the check in All checks if unsure.', 'Toca Pay. Espera la aprobación, el saldo final y el recibo. En para llevar y entregas la cocina puede recibir el ticket ANTES de que termine el pago — revisa la cuenta en All checks si no estás seguro.'],
            ['Match the check number to the bag, drinks and sides. Use the name plus a second identifier before handing it off. Keep unpaid orders apart.', 'Compara el número de cuenta con la bolsa, bebidas y acompañantes. Usa el nombre y otro dato antes de entregar. Separa las órdenes sin pagar.'],
        ],
        say: ['At handoff: "I see the kitchen ticket. Let me confirm the payment before I hand this over."', 'Al entregar: "Veo el ticket de cocina. Déjeme confirmar el pago antes de entregarle."'],
    },
    {
        id: 'guest-left-unpaid', cat: 'counter', source: 'manual', page: 22,
        title: ['Guest left without paying / payment failed after the ticket printed', 'El cliente se fue sin pagar / el pago falló después de imprimir el ticket'],
        keywords: ['left without paying', 'walked out', 'walk out', 'unpaid', 'dine and dash', 'declined after printing', 'se fue sin pagar', 'no pago'],
        steps: [
            ['Card declined after printing: ask the line to HOLD the order. Check Pay for a partial approval and collect only the remaining amount. Uncertain result? Check the original device and its queue first (see "Toast is offline").', 'Tarjeta rechazada después de imprimir: pide a la línea que DETENGA la orden. Revisa en Pay si se aprobó una parte y cobra solo lo que falta. ¿No está claro? Revisa primero la terminal original y su cola (ve "Toast está sin internet").'],
            ['Guest left without paying: hold any remaining bags. Check for other payments and duplicate checks.', 'El cliente se fue sin pagar: guarda las bolsas que queden. Revisa si hay otros pagos o cuentas duplicadas.'],
            ['Notify the lead and write down the check number. Leave the balance for authorized resolution.', 'Avísale al encargado y apunta el número de cuenta. Deja el saldo para que lo resuelva alguien autorizado.'],
        ],
        warn: ['Never close an unpaid check as cash.', 'Nunca cierres una cuenta sin pagar como efectivo.'],
    },
    {
        id: 'rush-delay', cat: 'counter', source: 'manual', page: 26, perm: '3.29',
        title: ['Too busy — add wait time or pause (snooze) online orders', 'Muy lleno — agregar tiempo de espera o pausar órdenes en línea'],
        path: ['All checks (Order Manager) › Manage Online Orders', 'All checks (Order Manager) › Manage Online Orders'],
        keywords: ['rush', 'too busy', 'slammed', 'snooze', 'pause online', 'stop online orders', 'delay', 'wait time', 'throttle', 'added delay', 'hora pico', 'muy lleno', 'pausar', 'parar ordenes en linea', 'tiempo de espera'],
        steps: [
            ['Ask the kitchen for a realistic next pickup time. Check the oldest active ticket and upcoming scheduled orders. Decide which channels need relief and WHO will restore them.', 'Pregúntale a la cocina el tiempo real para la siguiente orden. Revisa el ticket activo más viejo y las órdenes programadas. Decide qué canales necesitan pausa y QUIÉN los va a reactivar.'],
            ['Still accepting — extend the estimate: All checks (Order Manager) › Manage Online Orders › Toast Online Orders. Check Takeout and Delivery separately. Choose Added delay under the affected service (normal 15 min, kitchen needs 30 → add 15, assuming no existing delay) › Update.', 'Todavía aceptando — alargar el tiempo: All checks (Order Manager) › Manage Online Orders › Toast Online Orders. Revisa Takeout y Delivery por separado. Escoge Added delay en el servicio afectado (normal 15 min, la cocina necesita 30 → agrega 15, si no hay otro retraso) › Update.'],
            ['Reopen the control and verify the setting. Update the counter quote. Contact guests at risk of missing an existing promise — a new estimate doesn\'t fix tickets already accepted.', 'Vuelve a abrir y revisa que quedó. Cambia el tiempo que dices en el mostrador. Contacta a clientes que no van a estar a tiempo — un tiempo nuevo no arregla órdenes ya aceptadas.'],
            ['Can\'t take more — temporary pause: with approval, select ONLY the affected channel › Snooze › duration › OK (some terminals show Throttle Online Orders in Pending Orders). Check each marketplace separately; if one is missing or locked, call the authorized lead.', 'No podemos más — pausa temporal: con aprobación, escoge SOLO el canal afectado › Snooze › tiempo › OK (en algunas terminales es Throttle Online Orders en Pending Orders). Revisa cada app por separado; si falta o está bloqueada, llama al encargado autorizado.'],
            ['Set a timer and keep working accepted tickets; assign someone to watch incoming work. At recovery, reopen the control, restore the prior setting (or verify the timed pause expired), restore the original delay and confirm the status on screen.', 'Pon un temporizador y sigue con las órdenes aceptadas; que alguien vigile lo que entra. Al terminar, abre otra vez, regresa la configuración anterior (o revisa que la pausa expiró), quita el retraso y confirma en pantalla.'],
        ],
        tips: [['Only one ingredient is out? Use Quick Edit instead (see "86 an item"). Check existing orders and tell expo which dishes are affected.', '¿Solo se acabó un ingrediente? Mejor usa Quick Edit (ve "Poner en 86"). Revisa órdenes existentes y dile a expo qué platillos se afectan.']],
        warn: ['Early driver: check the real ticket status and give a realistic wait. Keep the order Active until EVERY bag is ready — never mark an unfinished order ready to clear the queue.', 'Repartidor temprano: revisa el estado real y da un tiempo real. Deja la orden en Active hasta que CADA bolsa esté lista — nunca marques lista una orden sin terminar para limpiar la cola.'],
    },
    {
        id: 'expo-missing-order', cat: 'counter', source: 'manual', page: 27,
        title: ['Find a missing order or ticket before cooking (expo)', 'Encontrar una orden o ticket que falta antes de cocinar (expo)'],
        keywords: ['missing order', 'no ticket', 'expo', 'cant find order', 'ticket missing', 'canceled after printing', 'orden perdida', 'falta ticket', 'no encuentro la orden', 'not showing up', 'didnt show up', 'never came in', 'didnt print', 'no slip'],
        steps: [
            ['Assign ONE person to coordinate the register, cooks and pickup shelf. Use the same check number from the first call to the last bag.', 'Pon a UNA persona a coordinar la caja, los cocineros y la repisa. Usa el mismo número de cuenta de principio a fin.'],
            ['No match on this terminal: ask for the confirmation, location, channel and promised time. Check All checks and every Orders Hub tab. Verify it wasn\'t the OTHER DD Mau location. Contact that store or the partner before promising a transfer or charging again.', 'No aparece en esta terminal: pide la confirmación, sucursal, canal y hora prometida. Revisa All checks y cada pestaña de Orders Hub. Confirma que no fue en la OTRA sucursal de DD Mau. Contacta esa sucursal o la app antes de prometer algo o cobrar otra vez.'],
            ['Needs Approval or Scheduled: review availability before approving and confirm the kitchen start. Check the assigned auto-fire device. Fire Now only for an approved early start.', 'Needs Approval o Scheduled: revisa disponibilidad antes de aprobar y confirma cuándo empieza la cocina. Revisa la terminal de auto-fire. Fire Now solo si se aprobó empezar antes.'],
            ['Active but no slip: ask each station what arrived and look for a backup print. Check the sending register\'s Print Queue. If reprint isn\'t available, mark ONE handwritten ticket with the original check number and time.', 'Activa pero sin ticket: pregunta a cada estación qué le llegó y busca una impresión de respaldo. Revisa la Print Queue de la caja que mandó. Si no se puede reimprimir, haz UN ticket a mano con el número de cuenta y la hora.'],
            ['Receipt only, or one station missing: confirm what was sent and compare station items. A working receipt printer says nothing about the label printer. Call out only the missing items.', 'Solo salió el recibo, o falta una estación: confirma qué se mandó y compara por estación. Que el recibo imprima no dice nada de la impresora de etiquetas. Pide solo lo que falta.'],
            ['Canceled after printing: call each station and pull all matching tickets, labels and staged bags. Confirm whether food was already handed off. Check payment and dispatch separately.', 'Cancelada después de imprimir: avísale a cada estación y quita todos los tickets, etiquetas y bolsas. Confirma si ya se entregó comida. Revisa el pago y la entrega por separado.'],
        ],
    },
    {
        id: 'pack-release', cat: 'counter', source: 'manual', page: 27,
        title: ['Pack and hand off bags (pickup & drivers)', 'Empacar y entregar bolsas (para recoger y repartidores)'],
        keywords: ['pack', 'bag', 'bags', 'handoff', 'hand off', 'pickup shelf', 'release order', 'wrong bag', 'empacar', 'bolsa', 'bolsas', 'entregar'],
        steps: [
            ['Read every line aloud. Match proteins, sauces, allergy notes, sides, drinks and utensils. Confirm hot and cold bags belong together.', 'Lee cada línea en voz alta. Revisa proteínas, salsas, notas de alergia, acompañantes, bebidas y cubiertos. Confirma que las bolsas frías y calientes van juntas.'],
            ['Mark bags "42 • 1 of 2" and "42 • 2 of 2" and keep them together. Label missing? See "Sticky labels missing". Check for a later add-on before sealing.', 'Marca las bolsas "42 • 1 de 2" y "42 • 2 de 2" y júntalas. ¿Falta etiqueta? Ve "Faltan etiquetas". Revisa si hubo algo agregado después antes de cerrar.'],
            ['Match the name and check or platform number. For a driver, compare the live pickup screen. Check payment status before release; collect a pickup balance ONCE.', 'Revisa nombre y número de cuenta o de la app. Con repartidor, compara con su pantalla en vivo. Revisa el pago antes de entregar; cobra el saldo UNA vez.'],
            ['Hand over both bags together. Complete the pickup as applicable. Toast Delivery: follow the driver status — don\'t mark it delivered yourself.', 'Entrega las dos bolsas juntas. Completa la recogida si aplica. Toast Delivery: sigue el estado del repartidor — no la marques entregada tú.'],
        ],
        say: ['"Can you show me the order number? I have two bags and a drink for this pickup." Don\'t call out phone numbers or delivery addresses.', '"¿Me enseña el número de orden? Tengo dos bolsas y una bebida para esta orden." No digas en voz alta teléfonos ni direcciones.'],
    },
    {
        id: 'end-of-rush', cat: 'counter', source: 'manual', page: 29,
        title: ['End-of-rush checklist', 'Lista para cuando termina la hora pico'],
        keywords: ['end of rush', 'after rush', 'checklist', 'restore', 'follow up', 'fin de hora pico', 'despues del rush', 'lista'],
        steps: [
            ['Check incoming channels and any delays or snoozes — restore them.', 'Revisa los canales y cualquier retraso o pausa — reactívalos.'],
            ['Check outstanding pickups and queued payments (⋮ › Device Status › Queues).', 'Revisa órdenes sin recoger y pagos en cola (⋮ › Device Status › Queues).'],
            ['List unresolved complaints. Assign a name and a time to every follow-up.', 'Apunta las quejas sin resolver. Ponle nombre y hora a cada pendiente.'],
        ],
    },

    // ── COMPLAINTS & SAFETY ─────────────────────────────────────────────
    {
        id: 'allergy-safety', cat: 'guest', source: 'manual', page: 28, warnFirst: true,
        title: ['Allergy or safety concern (allergic reaction, foreign object, illness)', 'Alergia o problema de seguridad (reacción alérgica, objeto extraño, enfermedad)'],
        keywords: ['allergy', 'allergic', 'allergic reaction', 'anaphylaxis', 'epipen', '911', 'foreign object', 'hair', 'sick', 'illness', 'food poisoning', 'alergia', 'alergico', 'reaccion', 'objeto', 'enfermo'],
        warn: ['Possible serious allergic reaction: CALL 911 immediately. Follow emergency instructions and the guest\'s emergency plan. Get the shift lead. Do NOT delay emergency care to find a receipt or process a refund.', 'Posible reacción alérgica grave: LLAMA AL 911 de inmediato. Sigue las instrucciones de emergencia y el plan del cliente. Llama al encargado. NO retrases la ayuda por buscar un recibo o hacer un reembolso.'],
        steps: [
            ['Allergy BEFORE serving: stop the handoff. Verify the dish, ingredients and cross-contact concerns with the cook. If uncertain, say so plainly.', 'Alergia ANTES de servir: detén la entrega. Revisa el platillo, ingredientes y contacto cruzado con el cocinero. Si no estás seguro, dilo claro.'],
            ['Never remove a topping and assume the rest of the food is safe — remake it.', 'Nunca quites un ingrediente y asumas que lo demás es seguro — hazlo de nuevo.'],
            ['Foreign object or illness report: ask if anyone needs urgent help. Stop serving the suspect item, isolate the food and packaging, and notify the lead immediately.', 'Objeto extraño o reporte de enfermedad: pregunta si alguien necesita ayuda urgente. Deja de servir ese platillo, aparta la comida y el empaque, y avísale al encargado de inmediato.'],
            ['Record the check, time, product and the guest\'s account. Follow the location\'s incident procedure. Don\'t guess the cause.', 'Apunta la cuenta, hora, producto y lo que dice el cliente. Sigue el procedimiento de incidentes. No adivines la causa.'],
        ],
    },
    {
        id: 'complaint', cat: 'guest', source: 'manual', page: 28,
        title: ['Resolve a complaint at the counter (wrong or missing item, wrong bag, never arrived)', 'Resolver una queja en el mostrador (platillo equivocado o faltante, bolsa equivocada, no llegó)'],
        keywords: ['complaint', 'upset', 'wrong order', 'missing item', 'wrong protein', 'wrong bag', 'never arrived', 'didnt get food', 'angry guest', 'queja', 'enojado', 'orden equivocada', 'falto', 'no llego', 'bolsa equivocada'],
        steps: [
            ['Start with "I\'m sorry that happened. Can I check your order number and where you placed it?" Listen, verify the check and agree on ONE remedy within your authority.', 'Empieza con "Siento mucho lo que pasó. ¿Me da su número de orden y dónde la hizo?" Escucha, revisa la cuenta y acuerden UNA solución dentro de lo que puedes hacer.'],
            ['Wrong protein or missing item: ask "Would you prefer a replacement or help with a refund?" Remake = label one replacement ticket and alert the station. Refund = verify the source and payment first (see "Refund one item"; app orders go through the app).', 'Proteína equivocada o falta algo: pregunta "¿Prefiere que se lo reponga o que le ayude con un reembolso?" Reponer = un ticket de reemplazo y avísale a la estación. Reembolso = revisa primero de dónde vino y el pago (ve "Reembolsar un platillo"; las órdenes de app se hacen por la app).'],
            ['Wrong bag: hold the matching order and check other bags. Keep returned food away from outgoing food. Make fresh replacements per store procedure. Driver already left? See "Where is the driver?" or contact the marketplace.', 'Bolsa equivocada: guarda la orden correcta y revisa las otras bolsas. Separa la comida regresada de la que sale. Haz reemplazos nuevos. ¿El repartidor ya se fue? Ve "¿Dónde está el repartidor?" o contacta la app.'],
            ['Guest says it never arrived: verify the location and channel. Toast Delivery: check status and contact the provider. Marketplace: guide the guest to the app\'s Help. Agree on a callback before promising a refund.', 'El cliente dice que nunca llegó: revisa sucursal y canal. Toast Delivery: revisa el estado y contacta al proveedor. App: guía al cliente a la Ayuda de la app. Acuerden una llamada antes de prometer reembolso.'],
            ['No receipt or alleged double charge: search by time, amount and masked card digits. Check for one pending authorization vs. two actual payments. If unresolved, save the check number for review.', 'Sin recibo o dice que le cobraron doble: busca por hora, cantidad y últimos dígitos. Revisa si es un cargo pendiente o dos pagos reales. Si no se resuelve, guarda el número de cuenta para revisarlo.'],
        ],
        say: ['Close the loop: "Here is what I was able to do today. Our shift lead will follow up by the time we agreed." Record the action, amount, manager and anything still open — keep sensitive info private.', 'Cierra el tema: "Esto es lo que pude hacer hoy. El encargado le dará seguimiento a la hora que acordamos." Apunta lo que hiciste, la cantidad, el gerente y lo pendiente — sin datos privados.'],
    },

    // ── PRINTERS & TICKETS ──────────────────────────────────────────────
    {
        id: 'reprint-kitchen', cat: 'printers', source: 'manual', page: 2, perm: '1.1 / 1.2',
        title: ['Reprint a kitchen ticket (kitchen lost the ticket)', 'Reimprimir un ticket de cocina (la cocina perdió el ticket)'],
        path: ['All checks › select check › Update › ••• › Reprint kitchen tickets', 'All checks › escoge la cuenta › Update › ••• › Reprint kitchen tickets'],
        keywords: ['reprint', 'resend', 'kitchen ticket', 'lost ticket', 'missing ticket', 'reimprimir', 'reenviar', 'ticket de cocina', 'se perdio'],
        steps: [
            ['Ask the station whether it already started the food.', 'Pregúntale a la estación si ya empezó la comida.'],
            ['In Quick Order tap All checks (or open Order Manager / Payment Terminal). Pick Open, Paid or Closed. Match the check number, items and pickup name.', 'En Quick Order toca All checks (o abre Order Manager / Payment Terminal). Escoge Open, Paid o Closed. Revisa el número de cuenta, los platillos y el nombre para recoger.'],
            ['Select Update — even on a paid check. Open the three dots (•••) on the order and tap Reprint kitchen tickets ONCE.', 'Toca Update — aunque la cuenta ya esté pagada. Abre los tres puntos (•••) de la orden y toca Reprint kitchen tickets UNA vez.'],
            ['Check the right station got the slip. Tell the cook it is a copy: "Copy of #42 — please make only the missing tofu bowl." Confirm the guest was charged only once.', 'Revisa que salió en la estación correcta. Dile al cocinero que es una copia: "Copia de la #42 — solo hagan el bowl de tofu que falta." Confirma que al cliente se le cobró una sola vez.'],
        ],
        tips: [
            ['Scheduled order: check Orders Hub › Scheduled first. Fire Now starts cooking — use it only when you mean to start the food.', 'Orden programada: revisa primero Orders Hub › Scheduled. Fire Now empieza a cocinar — úsalo solo si de verdad quieres empezar la comida.'],
            ['Third-party order (DoorDash, etc.) may block reprints: copy the details onto a handwritten ticket and check off what the cook received.', 'Orden de terceros (DoorDash, etc.) puede no dejar reimprimir: copia los datos en un ticket a mano y marca lo que recibió el cocinero.'],
            ['A later add-on prints on its own ticket — Toast can\'t combine separate sends into one reprint. Compare each round with the check.', 'Lo que se agregó después sale en otro ticket — Toast no junta envíos separados en una sola reimpresión. Compara cada envío con la cuenta.'],
        ],
        warn: ['Never ring the food again just to make paper print. A receipt is for the guest; a kitchen reprint goes to prep; sticky labels have their own printer.', 'Nunca vuelvas a marcar la comida solo para que imprima. El recibo es para el cliente; la reimpresión de cocina va a preparación; las etiquetas tienen su propia impresora.'],
    },
    {
        id: 'printer-offline', cat: 'printers', source: 'manual', page: 3,
        title: ['Fix an offline printer — which printer is offline?', 'Arreglar una impresora fuera de línea — ¿cuál impresora es?'],
        path: ['Main menu › Setup › Printer Setup › Refresh', 'Menú principal › Setup › Printer Setup › Refresh'],
        keywords: ['printer', 'offline', 'not printing', 'kitchen printer', 'receipt printer', 'printer setup', 'device status', 'queue', 'impresora', 'no imprime', 'fuera de linea', 'not working', 'printer down', 'receipt printer not working', 'kitchen printer not working'],
        steps: [
            ['First ask: is it one item, one station, one register, or EVERY device? If several devices show Offline Mode, go to "Toast is offline" instead — don\'t touch cables.', 'Primero pregunta: ¿es un platillo, una estación, una caja o TODOS los aparatos? Si varios aparatos dicen Offline Mode, ve a "Toast está sin internet" — no toques cables.'],
            ['On the register that placed the order: Setup › Printer Setup › Refresh. Find the printer for that station and read Connected or Offline.', 'En la caja que mandó la orden: Setup › Printer Setup › Refresh. Busca la impresora de esa estación y mira si dice Connected u Offline.'],
            ['Select the printer and use the test ticket / test receipt option if there is one. Have the station read it back. (A test proves the printer prints — not that an item is routed there.)', 'Escoge la impresora y usa la opción de ticket de prueba si aparece. Que la estación lo lea. (La prueba demuestra que imprime — no que un platillo esté mandado ahí.)'],
            ['On the sending register: top-right three dots (⋮) › Device Status. In Status check the Toast network. In Queues open Print Queue and match the printer, job and time.', 'En la caja que mandó: los tres puntos de arriba a la derecha (⋮) › Device Status. En Status revisa la red de Toast. En Queues abre Print Queue y busca la impresora, el trabajo y la hora.'],
            ['Wired printer showing Offline: check the Ethernet cable and its link lights. If there is NO outage, switch off only that printer for 30 seconds, turn it on, then Refresh and test again.', 'Impresora con cable que dice Offline: revisa el cable de red y sus lucecitas. Si NO hay falla general, apaga solo esa impresora 30 segundos, préndela, y vuelve a hacer Refresh y la prueba.'],
        ],
        warn: ['Failed or failover: check the backup printer before retrying. If a job is still missing after the printer is back, select just that job and use Start printing if offered — watch for late copies. Never use Clear all.', 'Fallo o impresora de respaldo: revisa la impresora de respaldo antes de reintentar. Si un trabajo sigue faltando cuando regresa la impresora, escoge solo ese trabajo y usa Start printing si aparece — cuidado con copias que salen tarde. Nunca uses Clear all.'],
    },
    {
        id: 'printer-hardware', cat: 'printers', source: 'manual', page: 4,
        title: ['Printer has an error light, jammed or out of paper', 'La impresora tiene luz de error, está atorada o sin papel'],
        keywords: ['error light', 'jam', 'paper', 'roll', 'no paper', 'cover', 'feed', 'blank', 'luz roja', 'atorada', 'papel', 'rollo', 'tapa'],
        steps: [
            ['No power or error light: check power, that the cover is latched, the correct roll is in and the paper path is clear. Follow the roll diagram inside the cover.', 'Sin luz o con luz de error: revisa la corriente, que la tapa esté bien cerrada, que sea el rollo correcto y que el papel pase bien. Sigue el dibujo del rollo dentro de la tapa.'],
            ['No paper movement: close the cover and press Feed ONCE. If it is stuck, stop and follow that model\'s jam steps.', 'El papel no avanza: cierra la tapa y presiona Feed UNA vez. Si está atorado, detente y sigue los pasos de atasco de ese modelo.'],
            ['Blank tickets: the thermal roll is in backwards — flip it so the paper comes off the bottom toward you.', 'Tickets en blanco: el rollo térmico está al revés — voltéalo para que el papel salga por abajo hacia ti.'],
        ],
        warn: ['Keep hands and tools away from the cutter and the hot print head. Don\'t force the cover.', 'No metas las manos ni herramientas cerca de la cuchilla ni de la cabeza caliente. No fuerces la tapa.'],
    },
    {
        id: 'sticky-labels', cat: 'printers', source: 'manual', page: 4,
        title: ['Sticky labels missing / label printer stopped (Epson TM-L100)', 'Faltan etiquetas / la impresora de etiquetas paró (Epson TM-L100)'],
        keywords: ['sticky label', 'label', 'labels', 'item label', 'l100', 'tm-l100', 'l90', 'sticker', 'etiqueta', 'etiquetas', 'calcomania'],
        steps: [
            ['Keep the line moving: read the order from the POS and write the check number, name, item, modifiers and any allergy alert on a temporary label. Match it to the container with the cook.', 'Que no se pare la línea: lee la orden en el POS y escribe número de cuenta, nombre, platillo, modificadores y cualquier alerta de alergia en una etiqueta temporal. Pégala en el contenedor junto con el cocinero.'],
            ['Mark which labels you replaced by hand. If a label prints later, compare it to that list before using it.', 'Apunta qué etiquetas hiciste a mano. Si una etiqueta sale después, compárala con esa lista antes de usarla.'],
            ['Check the printer: power, cover latch, and the right roll — sticky label stock for the TM-L100 / L90. A receipt roll is NOT a label roll.', 'Revisa la impresora: corriente, que la tapa cierre y el rollo correcto — rollo de etiquetas para la TM-L100 / L90. Un rollo de recibos NO es rollo de etiquetas.'],
            ['Still offline? Use "Fix an offline printer" (Printer Setup › Refresh and Device Status › Queues).', '¿Sigue fuera de línea? Usa "Arreglar una impresora fuera de línea" (Printer Setup › Refresh y Device Status › Queues).'],
        ],
        tips: [['A kitchen reprint may go to several stations — a single replacement sticker is not guaranteed. Use the handwritten backup.', 'Una reimpresión de cocina puede salir en varias estaciones — no siempre sale solo una etiqueta. Usa la etiqueta a mano.']],
        warn: ['Never create a second order just to force a label to print.', 'Nunca hagas una segunda orden solo para que salga una etiqueta.'],
    },
    {
        id: 'duplicate-slips', cat: 'printers', source: 'manual', page: 4,
        title: ['Two copies printed, or only one dish doesn\'t print', 'Salieron dos copias, o solo un platillo no imprime'],
        keywords: ['duplicate', 'two copies', 'double ticket', 'printed twice', 'one dish', 'slow printer', 'routing', 'duplicado', 'dos copias', 'doble'],
        steps: [
            ['Two copies: compare item, station, check number and time. One bowl label plus one prep ticket can be on purpose. Stop duplicate cooking and keep both slips for review.', 'Dos copias: compara platillo, estación, número de cuenta y hora. Una etiqueta del bowl y un ticket de preparación puede ser normal. Que no cocinen doble y guarda los dos papeles para revisarlos.'],
            ['Connected but slow: check the queue (Device Status › Queues) and the backup station BEFORE reprinting. Note the sent and printed times.', 'Conectada pero lenta: revisa la cola (Device Status › Queues) y la estación de respaldo ANTES de reimprimir. Apunta la hora de envío y de impresión.'],
            ['Only one dish fails: compare a working item at the same station. Write down the missing item, modifier, dining option and check number for the setup lead. Leave the routing alone.', 'Solo un platillo falla: compara con otro platillo que sí imprime en esa estación. Apunta el platillo, modificador, opción y número de cuenta para el encargado. No cambies la configuración.'],
        ],
    },

    // ── FIND & CHANGE ORDERS ────────────────────────────────────────────
    {
        id: 'find-check', cat: 'checks', source: 'manual', page: 5, perm: '1.4 / 1.8 / 3.23',
        title: ['Find a check (this shift, older, or no receipt)', 'Encontrar una cuenta (de este turno, vieja o sin recibo)'],
        path: ['Manager Activities › Find Checks & Issue Refund', 'Manager Activities › Find Checks & Issue Refund'],
        keywords: ['find check', 'search', 'look up', 'closed check', 'old order', 'last four', 'advanced check search', 'buscar cuenta', 'orden vieja', 'ultimos cuatro'],
        steps: [
            ['Ask for the location, pickup name, about what time, and the total.', 'Pregunta la sucursal, el nombre para recoger, más o menos la hora y el total.'],
            ['This shift: Quick Order › All checks, or main menu › Order Manager (Payment Terminal). Choose Open, Paid or Closed. Check the server filter if a coworker took the order.', 'De este turno: Quick Order › All checks, o menú principal › Order Manager (Payment Terminal). Escoge Open, Paid o Closed. Revisa el filtro de empleado si otra persona tomó la orden.'],
            ['Search the check number or name and match the food and total. A paid check can still be waiting for a tip or closure.', 'Busca el número de cuenta o el nombre y compara la comida y el total. Una cuenta pagada puede seguir esperando propina o cierre.'],
            ['Older check: Manager Activities › Find Checks & Issue Refund. Pick the check number and business date, or search customer info, order ID or the card\'s last four digits.', 'Cuenta vieja: Manager Activities › Find Checks & Issue Refund. Escoge número de cuenta y fecha del día de negocio, o busca datos del cliente, número de orden o los últimos 4 de la tarjeta.'],
            ['Amount or date range: ⋮ › Advanced Check Search. Scheduled orders: try the fulfillment (pickup) date.', 'Por cantidad o rango de fechas: ⋮ › Advanced Check Search. Órdenes programadas: busca por la fecha de entrega (recoger).'],
        ],
        warn: ['Privacy: confirm the right check quietly ("Could you confirm the order name and total?"). Never ask for a card PIN, CVV or full card number, and don\'t show other guests\' details.', 'Privacidad: confirma la cuenta con discreción ("¿Me confirma el nombre de la orden y el total?"). Nunca pidas el PIN, CVV ni el número completo de la tarjeta, y no enseñes datos de otros clientes.'],
    },
    {
        id: 'reprint-receipt', cat: 'checks', source: 'manual', page: 5,
        title: ['Reprint or resend a guest receipt (print, text or email)', 'Reimprimir o reenviar el recibo del cliente (imprimir, mensaje o correo)'],
        path: ['All checks › select check › Pay ($) › Receipt', 'All checks › escoge la cuenta › Pay ($) › Receipt'],
        keywords: ['receipt', 'copy', 'reprint receipt', 'email receipt', 'text receipt', 'itemized', 'recibo', 'copia', 'correo', 'mensaje'],
        steps: [
            ['From All checks select the check › Pay ($) › Receipt. Do NOT collect payment again.', 'Desde All checks escoge la cuenta › Pay ($) › Receipt. NO vuelvas a cobrar.'],
            ['Choose Itemized receipt for print, text or email and confirm where it goes with the guest. For paper, choose Closed receipt (or a signature copy if offered). Select Done.', 'Escoge Itemized receipt para imprimir, mensaje o correo y confirma con el cliente a dónde se manda. En papel, escoge Closed receipt (o copia de firma si aparece). Toca Done.'],
            ['Prior-day check: use the receipt action only if the terminal offers it. If not, pass the verified request to the lead — don\'t change the payment.', 'Cuenta de otro día: usa la opción de recibo solo si la terminal la ofrece. Si no, pásale la solicitud al encargado — no cambies el pago.'],
        ],
    },
    {
        id: 'add-item', cat: 'checks', source: 'manual', page: 6, perm: '1.1 / 1.2',
        title: ['Add an item or add-on to an open order', 'Agregar un platillo o extra a una orden abierta'],
        path: ['All checks › select check › Update', 'All checks › escoge la cuenta › Update'],
        keywords: ['add item', 'add on', 'add-on', 'extra', 'modifier', 'repeat', 'agregar', 'extra', 'modificador', 'repetir'],
        steps: [
            ['Existing order: All checks › select the check › Update. New order: start in Quick Order. Read back the pickup name and dining option.', 'Orden existente: All checks › escoge la cuenta › Update. Orden nueva: empieza en Quick Order. Repite el nombre para recoger y la opción.'],
            ['Tap the menu group and item, or search by name. Choose the required modifiers, portion and quantity. For another matching item tap it and choose Repeat — then check the options again.', 'Toca el grupo y el platillo, o búscalo por nombre. Escoge los modificadores, porción y cantidad. Para otro igual tócalo y escoge Repeat — y vuelve a revisar las opciones.'],
            ['Use Send if appropriate, or Pay at the counter (Pay can fire the food before the card is approved). Check the kitchen received the addition.', 'Usa Send si aplica, o Pay en el mostrador (Pay puede mandar la comida antes de que se apruebe la tarjeta). Revisa que la cocina recibió lo agregado.'],
        ],
        tips: [['Already paid? See "Guest already paid and wants one more thing".', '¿Ya pagó? Ve "El cliente ya pagó y quiere algo más".']],
    },
    {
        id: 'special-request', cat: 'checks', source: 'manual', page: 6, perm: '3.25 (open item)',
        title: ['Special request (sauce on side) or a one-time open item', 'Petición especial (salsa aparte) o un artículo abierto de una vez'],
        path: ['Select the item › Special Request', 'Escoge el platillo › Special Request'],
        keywords: ['special request', 'on the side', 'no onions', 'note', 'open item', 'custom item', 'not on menu', 'price override', 'open price', 'custom price', 'peticion especial', 'aparte', 'sin cebolla', 'articulo abierto'],
        steps: [
            ['Use a set-up modifier first if one exists.', 'Primero usa un modificador ya configurado si existe.'],
            ['Otherwise select the item › Special Request › type clear text ("Sauce on side") › approved price if needed › Add request.', 'Si no, escoge el platillo › Special Request › escribe claro ("Salsa aparte") › precio aprobado si hace falta › Add request.'],
            ['To remove it before sending: reopen Special Request and deselect it.', 'Para quitarla antes de mandar: abre otra vez Special Request y deselecciónala.'],
            ['One-time open item (if authorized): tap + Open item above the menus, choose the set-up category, enter a specific name and the approved price. Check tax, total and the kitchen ticket.', 'Artículo abierto de una vez (si tienes permiso): toca + Open item arriba de los menús, escoge la categoría, escribe un nombre claro y el precio aprobado. Revisa impuesto, total y ticket de cocina.'],
        ],
        warn: ['Allergy alert: pause the order. Tell the manager and cook directly, check ingredients and cross-contact, and get a read-back. Never promise a dish is safe based on a POS note.', 'Alerta de alergia: pausa la orden. Avísale directo al gerente y al cocinero, revisa ingredientes y contacto cruzado, y pide que te lo repitan. Nunca prometas que un platillo es seguro por una nota en el POS.'],
    },
    {
        id: 'dining-option', cat: 'checks', source: 'manual', page: 6,
        title: ['Change dine-in to takeout (dining option)', 'Cambiar de comer aquí a para llevar (opción)'],
        path: ['Check ••• › Dining option', 'Cuenta ••• › Dining option'],
        keywords: ['dining option', 'dine in', 'takeout', 'take out', 'to go', 'para llevar', 'comer aqui', 'order type', 'change order type', 'tipo de orden'],
        steps: [
            ['Open the check\'s three dots (•••) › Dining option.', 'Abre los tres puntos de la cuenta (•••) › Dining option.'],
            ['Select the new option and confirm if the order was already sent.', 'Escoge la nueva opción y confirma si la orden ya se había mandado.'],
            ['Tell expo about the packaging change.', 'Avísale a expo del cambio de empaque.'],
        ],
        tips: [['Automatic fees can change with the dining option — check the total again.', 'Los cargos automáticos pueden cambiar con la opción — revisa el total otra vez.']],
    },
    {
        id: 'add-item-paid', cat: 'checks', source: 'manual', page: 22,
        title: ['Guest already paid and wants one more thing (add to a closed order)', 'El cliente ya pagó y quiere algo más (agregar a una orden cerrada)'],
        keywords: ['add item', 'closed check', 'paid check', 'closed account', 'one more item', 'forgot item', 'wants a drink', 'add on after paying', 'agregar', 'cuenta cerrada', 'cuenta pagada', 'se le olvido', 'quiere una bebida', 'reopen', 'reopen check', 'reabrir'],
        steps: [
            ['Confirm the first sale went through.', 'Confirma que la primera venta sí pasó.'],
            ['Start a SEPARATE Quick Order for only the new item (e.g. the drink). Use the same pickup name.', 'Empieza una Quick Order APARTE solo con lo nuevo (ej. la bebida). Usa el mismo nombre.'],
            ['Collect the new amount and tell expo the original check number. Don\'t repeat the entrée.', 'Cobra la cantidad nueva y dile a expo el número de la cuenta original. No repitas el platillo fuerte.'],
            ['Only if you must change the SAME check (same day): Order Manager › Paid › select the check › Update, add the item, then Pay the new balance — or select the card payment › Adjust if offered. Get the guest\'s OK for any increase.', 'Solo si tienes que cambiar la MISMA cuenta (mismo día): Order Manager › Paid › escoge la cuenta › Update, agrega el platillo y luego Pay el saldo nuevo — o escoge el pago con tarjeta › Adjust si aparece. Pide el OK del cliente para cualquier aumento.'],
        ],
        warn: ['If the guest left, the card isn\'t available, or the screen disagrees — don\'t guess or force a charge. Call the lead with the check number and payment status.', 'Si el cliente ya se fue, no está la tarjeta o la pantalla no cuadra — no adivines ni fuerces un cobro. Llama al encargado con el número de cuenta y el estado del pago.'],
    },
    {
        id: 'split-check', cat: 'checks', source: 'manual', page: 12, perm: '1.20',
        title: ['Split a check (by item, evenly or by seat)', 'Dividir una cuenta (por platillo, en partes iguales o por asiento)'],
        path: ['Check ••• › Split', 'Cuenta ••• › Split'],
        keywords: ['split', 'separate checks', 'split evenly', 'split by seat', 'two cards', 'dividir', 'separar', 'partes iguales'],
        steps: [
            ['Ask if guests want separate receipts for specific food or just want to share one payment. Split BEFORE taking any money when possible.', 'Pregunta si quieren recibos separados por comida o solo compartir un pago. Divide ANTES de cobrar cuando se pueda.'],
            ['Select Split on the check or in its three-dot menu. Tap an item and drop it on a new check. Use Split evenly for a shared item, or Split by seat if seats were assigned.', 'Toca Split en la cuenta o en sus tres puntos. Toca un platillo y suéltalo en una cuenta nueva. Usa Split evenly para algo compartido, o Split by seat si hay asientos.'],
            ['Move mistakes back to the original and select Done. Swipe between checks and verify each subtotal, discount, service charge and tax before taking payment.', 'Regresa los errores a la original y toca Done. Desliza entre cuentas y revisa subtotal, descuento, cargo y impuesto de cada una antes de cobrar.'],
            ['Tell the kitchen if splitting before the first send creates separate tickets for one group. Confirm which items go in each bag.', 'Avísale a la cocina si dividir antes del primer envío hace tickets separados para un grupo. Confirma qué va en cada bolsa.'],
        ],
        tips: [['Two cards on one check without splitting: see "Take payment" (two tenders).', 'Dos tarjetas en una cuenta sin dividir: ve "Cobrar" (dos formas de pago).']],
    },
    {
        id: 'move-combine', cat: 'checks', source: 'manual', page: 12, perm: '1.16 / 1.17',
        title: ['Move a dish to another check, combine checks, or change the server', 'Pasar un platillo a otra cuenta, juntar cuentas o cambiar el empleado'],
        keywords: ['move item', 'combine checks', 'merge checks', 'transfer', 'change server', 'change table', 'look up check', 'mover', 'juntar cuentas', 'transferir', 'cambiar mesero'],
        steps: [
            ['Move a dish: on the source check select the item › Split › Look Up Check. Enter the destination check number, select the item, then Add beside the destination › Done. Verify both checks and tell expo the new number.', 'Mover un platillo: en la cuenta de origen escoge el platillo › Split › Look Up Check. Escribe el número de la cuenta destino, escoge el platillo y toca Add junto al destino › Done. Revisa las dos cuentas y dile a expo el número nuevo.'],
            ['Combine open checks: Order Manager › three dots › Combine checks. Select the DESTINATION first, then the other checks. Read the destination banner › Combine checks. Verify the combined total.', 'Juntar cuentas abiertas: Order Manager › tres puntos › Combine checks. Escoge primero la cuenta DESTINO y luego las otras. Lee el aviso del destino › Combine checks. Revisa el total.'],
            ['Change server: on the open order select the current server in the check menu, pick a clocked-in employee, then Hold or Send as appropriate. Never send food twice.', 'Cambiar empleado: en la orden abierta toca el empleado actual en el menú de la cuenta, escoge a alguien que esté trabajando y luego Hold o Send. Nunca mandes la comida dos veces.'],
        ],
        warn: ['Already paid? Keep the original payment intact — don\'t void it just to reorganize. Extra food after paying: see "Guest already paid and wants one more thing".', '¿Ya se pagó? Deja el pago original como está — no lo anules solo para reorganizar. Comida extra después de pagar: ve "El cliente ya pagó y quiere algo más".'],
    },

    // ── VOIDS, REMAKES & CANCELS ────────────────────────────────────────
    {
        id: 'void-item', cat: 'corrections', source: 'manual', page: 7, perm: '3.7 / 3.10',
        title: ['Remove or void an item (sent or not sent)', 'Quitar o anular un platillo (mandado o no)'],
        keywords: ['void', 'remove item', 'delete item', 'wrong item', 'mistake', 'change modifier', 'edit sent item', 'anular', 'quitar', 'borrar', 'error', 'cambiar modificador'],
        steps: [
            ['First check: was the food sent, and was payment taken? A void changes the sales record — it does NOT tell a cook to stop.', 'Primero revisa: ¿se mandó la comida y ya se cobró? Anular cambia el registro de ventas — NO le avisa al cocinero que pare.'],
            ['Not sent yet: tap the item in the check details. Change the quantity or modifier, or use Delete / Remove. Check the total before sending.', 'Si no se ha mandado: toca el platillo en la cuenta. Cambia la cantidad o el modificador, o usa Delete / Remove. Revisa el total antes de mandar.'],
            ['Already sent: call the station with the check number and ask them to pause that item. Open Order Manager › check › Update.', 'Si ya se mandó: llama a la estación con el número de cuenta y pide que paren ese platillo. Abre Order Manager › cuenta › Update.'],
            ['Modifier change: select the sent line, change the option and send the update. Read the change to the cook.', 'Cambio de modificador: escoge la línea mandada, cambia la opción y manda el cambio. Léeselo al cocinero.'],
            ['Remove food: tap the line › Void. For grouped items enter only the quantity to remove. Choose the TRUE reason and check the new balance.', 'Quitar comida: toca la línea › Void. Si hay varios iguales pon solo la cantidad a quitar. Escoge el motivo VERDADERO y revisa el nuevo saldo.'],
        ],
        tips: [['Already paid? Use a refund instead — see "Refund one item".', '¿Ya se pagó? Usa un reembolso — ve "Reembolsar un platillo".']],
    },
    {
        id: 'cancel-order', cat: 'corrections', source: 'manual', page: 7, perm: '3.7 / 3.8',
        title: ['Cancel a whole order', 'Cancelar una orden completa'],
        path: ['Update › check ••• › Void Order', 'Update › cuenta ••• › Void Order'],
        keywords: ['cancel order', 'void order', 'whole order', 'cancel', 'customer left', 'cancelar orden', 'anular orden', 'se fue'],
        steps: [
            ['Unpaid: Update › the check\'s three dots › Void Order › confirm › reason. Notify every affected station and verify the order is no longer open.', 'Sin pagar: Update › tres puntos de la cuenta › Void Order › confirmar › motivo. Avísale a cada estación y revisa que la orden ya no esté abierta.'],
            ['Paid: fix the payment FIRST (void it if same-day and still reversible, otherwise refund it). Then Void Order if needed.', 'Pagada: arregla el pago PRIMERO (anúlalo si es del mismo día y todavía se puede, si no reembólsalo). Después Void Order si hace falta.'],
            ['Online order placed directly through Toast: confirm the caller and alert the kitchen. Active delivery? Check the driver first (see "Where is the driver?"). Then Orders Hub › order › Update › Edit Check, check payment status and follow the same rules. Verify the kitchen stopped and the delivery status separately.', 'Orden en línea hecha directo en Toast: confirma quién llama y avísale a la cocina. ¿Entrega en camino? Revisa primero al repartidor (ve "¿Dónde está el repartidor?"). Luego Orders Hub › orden › Update › Edit Check, revisa el pago y sigue las mismas reglas. Revisa por separado que la cocina paró y el estado de la entrega.'],
            ['DoorDash / Uber Eats app order: use "Cancel a DoorDash / Uber Eats order we can\'t make" instead.', 'Orden de la app DoorDash / Uber Eats: usa "Cancelar una orden de DoorDash / Uber Eats que no podemos hacer".'],
        ],
        warn: ['Never void a check that was already refunded.', 'Nunca anules una cuenta que ya se reembolsó.'],
    },
    {
        id: 'remake', cat: 'corrections', source: 'manual', page: 7,
        title: ['Remake a dish (wrong or bad food)', 'Rehacer un platillo (comida equivocada o mala)'],
        keywords: ['remake', 'redo', 'wrong food', 'made wrong', 'replace', 'complaint', 'rehacer', 'mal hecho', 'reponer', 'queja'],
        steps: [
            ['Keep the original sale as is. Follow the approved remake procedure.', 'Deja la venta original como está. Sigue el procedimiento aprobado para rehacer.'],
            ['Mark ONE ticket "REMAKE" with the check number, item and the change.', 'Marca UN ticket como "REMAKE" con el número de cuenta, el platillo y el cambio.'],
            ['Confirm only that item is remade.', 'Confirma que solo se rehace ese platillo.'],
        ],
        tips: [['Example: two bowls ordered, one was wrong. Replacing it free = one remake. Guest wants money back instead = check payment status, then refund.', 'Ejemplo: pidieron dos bowls y uno salió mal. Reponerlo gratis = un remake. Si el cliente prefiere su dinero = revisa el pago y luego reembolsa.']],
    },

    // ── REFUNDS ─────────────────────────────────────────────────────────
    {
        id: 'refund-item', cat: 'refunds', source: 'manual', page: 9, perm: '3.8 / 3.23',
        title: ['Refund one item from a closed (paid) check', 'Reembolsar un platillo de una cuenta cerrada (pagada)'],
        path: ['Manager Activities › Find Checks & Issue Refund › check › Refund › By item(s)', 'Manager Activities › Find Checks & Issue Refund › cuenta › Refund › By item(s)'],
        keywords: ['refund', 'refund item', 'one item', 'missing item', 'closed check', 'money back', 'return', 'reembolso', 'reembolsar', 'devolver', 'falto', 'cuenta cerrada'],
        steps: [
            ['Find the check (see "Find a check"). Match the item, total, date and payment type. Check for a prior refund.', 'Busca la cuenta (ve "Encontrar una cuenta"). Revisa el platillo, total, fecha y forma de pago. Revisa si ya tiene un reembolso.'],
            ['Select Refund › By item(s).', 'Toca Refund › By item(s).'],
            ['Check ONLY the line being refunded. Change the quantity (e.g. 3 → 1) — Toast may select every unit by default. Review included tax and fees, then Next.', 'Marca SOLO la línea a reembolsar. Cambia la cantidad (ej. 3 → 1) — Toast puede marcar todas las unidades. Revisa impuesto y cargos, luego Next.'],
            ['Confirm the original payment. Enter only the tip amount being returned, if any. Next.', 'Confirma el pago original. Pon solo la propina que se regresa, si hay. Next.'],
            ['Add a clear reason ("Pickup #42 missing 1 of 3 rolls"). Next. Read the final total aloud; use Back to fix errors. Tap Confirm ONCE.', 'Escribe un motivo claro ("Pickup #42 faltó 1 de 3 rollos"). Next. Lee el total final en voz alta; usa Back para corregir. Toca Confirm UNA vez.'],
            ['Choose the receipt option, look for Refund Completed, verify the amount and offer the receipt. Cash: see "Refund cash".', 'Escoge el recibo, busca Refund Completed, revisa la cantidad y ofrece el recibo. Efectivo: ve "Reembolsar en efectivo".'],
        ],
        say: ['"I refunded one roll to your original payment method. Here\'s the receipt. Your bank controls when the credit appears."', '"Le reembolsé un rollo a su forma de pago original. Aquí está el recibo. Su banco decide cuándo aparece el crédito."'],
        warn: ['Toast generally allows ONE self-service refund per payment — combine all approved corrections now. A completed refund can\'t be canceled. Never void the same sale afterward.', 'Toast normalmente permite UN solo reembolso por pago — junta todas las correcciones ahora. Un reembolso hecho no se puede cancelar. Nunca anules la misma venta después.'],
    },
    {
        id: 'refund-entire', cat: 'refunds', source: 'manual', page: 9, perm: '3.8 / 3.23',
        title: ['Refund the entire order', 'Reembolsar la orden completa'],
        path: ['Find Checks & Issue Refund › check › Refund › Entire check', 'Find Checks & Issue Refund › cuenta › Refund › Entire check'],
        keywords: ['refund entire', 'refund whole order', 'full refund', 'refund everything', 'reembolso completo', 'toda la orden', 'todo'],
        steps: [
            ['Find the check and confirm who took the money (marketplace orders — DoorDash, Uber Eats, Grubhub — are refunded in the partner app, not Toast).', 'Busca la cuenta y confirma quién cobró (órdenes de DoorDash, Uber Eats, Grubhub se reembolsan en la app de ellos, no en Toast).'],
            ['Select Refund › Entire check. Review every selected item and service charge. Next.', 'Toca Refund › Entire check. Revisa cada platillo y cargo marcado. Next.'],
            ['Check the tip separately, confirm the original payment, add a clear reason, read the total aloud and tap Confirm ONCE.', 'Revisa la propina aparte, confirma el pago original, escribe un motivo, lee el total en voz alta y toca Confirm UNA vez.'],
        ],
        warn: ['One refund per payment — a completed refund can\'t be canceled. Don\'t void the sale afterward.', 'Un reembolso por pago — no se puede cancelar después. No anules la venta después.'],
    },
    {
        id: 'refund-amount', cat: 'refunds', source: 'manual', page: 10, perm: '3.8 / 3.23',
        title: ['Refund just a dollar amount (custom amount)', 'Reembolsar solo una cantidad (monto personalizado)'],
        path: ['Refund › Custom amount', 'Refund › Custom amount'],
        keywords: ['refund amount', 'custom amount', 'partial refund', 'dollar amount', 'some money back', 'reembolso parcial', 'cantidad', 'monto'],
        steps: [
            ['Use this only for an APPROVED dollar correction that can\'t be tied to a line item.', 'Úsalo solo para una corrección APROBADA que no se pueda ligar a un platillo.'],
            ['Find the check › Refund › Custom amount.', 'Busca la cuenta › Refund › Custom amount.'],
            ['Enter the amount INCLUDING any tax or fees. Tip is separate. Check the combined refund total, add a reason and Confirm once.', 'Escribe la cantidad INCLUYENDO impuesto o cargos. La propina va aparte. Revisa el total, escribe el motivo y Confirm una vez.'],
        ],
    },
    {
        id: 'refund-tip', cat: 'refunds', source: 'manual', page: 10,
        title: ['Refund part of a tip (guest over-tipped)', 'Reembolsar parte de la propina (el cliente dejó de más)'],
        path: ['Refund › Tip only', 'Refund › Tip only'],
        keywords: ['tip refund', 'overtip', 'too much tip', 'tip only', 'already settled', 'propina de mas', 'reembolsar propina'],
        steps: [
            ['Find the check › Refund › Tip only.', 'Busca la cuenta › Refund › Tip only.'],
            ['Enter the amount to RETURN: guest tipped $12 but meant $2 → enter $10.', 'Escribe lo que se REGRESA: dejó $12 pero quería $2 → escribe $10.'],
            ['Check the payment, reason and final amount, then Confirm.', 'Revisa el pago, motivo y total final, luego Confirm.'],
        ],
        tips: [['Same day and not settled yet? Just fix the tip instead — see "Fix a tip".', '¿Mismo día y todavía no se liquida? Mejor corrige la propina — ve "Corregir una propina".']],
    },
    {
        id: 'refund-tax', cat: 'refunds', source: 'manual', page: 10,
        title: ['Refund only the tax (guest already paid)', 'Reembolsar solo el impuesto (el cliente ya pagó)'],
        path: ['Refund › Tax only', 'Refund › Tax only'],
        keywords: ['tax refund', 'refund tax', 'tax only', 'after paying', 'already paid', 'devolver impuesto', 'reembolso impuesto'],
        steps: [
            ['Get verified exemption documentation first.', 'Primero pide el documento de exención.'],
            ['Find the check › Refund › Tax only. Check Refund Tax, enter exemption details if required.', 'Busca la cuenta › Refund › Tax only. Marca Refund Tax y pon los datos de exención si los pide.'],
            ['Inspect the result before confirming.', 'Revisa el resultado antes de confirmar.'],
        ],
    },
    {
        id: 'refund-cash', cat: 'refunds', source: 'manual', page: 10, perm: '1.6 / 1.7',
        title: ['Refund a cash payment', 'Reembolsar un pago en efectivo'],
        keywords: ['cash refund', 'refund cash', 'give cash back', 'reembolso efectivo', 'regresar efectivo'],
        steps: [
            ['Use the POS attached to the correct drawer. Find the original cash payment.', 'Usa el POS de la caja correcta. Busca el pago original en efectivo.'],
            ['Choose the refund type › reason › Next › Confirm.', 'Escoge el tipo de reembolso › motivo › Next › Confirm.'],
            ['When prompted, open the drawer and count back the exact amount ONCE. Close the drawer.', 'Cuando lo pida, abre la caja y cuenta la cantidad exacta UNA vez. Cierra la caja.'],
        ],
        warn: ['Do NOT also enter a Pay Out. Never substitute cash for a card refund.', 'NO hagas también un Pay Out. Nunca des efectivo en lugar de un reembolso a tarjeta.'],
    },
    {
        id: 'refund-split', cat: 'refunds', source: 'manual', page: 10,
        title: ['Refund a check paid with two cards / gift card', 'Reembolsar una cuenta pagada con dos tarjetas / tarjeta de regalo'],
        keywords: ['split payment refund', 'two cards', 'multiple payments', 'gift card refund', 'dos tarjetas', 'varios pagos', 'reembolso tarjeta de regalo'],
        steps: [
            ['Decide what goes back to which payment before you Confirm.', 'Decide cuánto regresa a cada pago antes de Confirm.'],
            ['Enter the amount for each original payment. For a $12 refund split $8 and $4, the amount left to allocate must reach $0. Verify the cards with the guest.', 'Pon la cantidad para cada pago original. Para $12 dividido en $8 y $4, lo que falta por asignar debe llegar a $0. Confirma las tarjetas con el cliente.'],
            ['Toast gift card: select the original gift card payment and complete the refund — value goes back to that card. Keep the receipt.', 'Tarjeta de regalo Toast: escoge el pago original con tarjeta de regalo y termina el reembolso — el valor regresa a esa tarjeta. Guarda el recibo.'],
        ],
        warn: ['Second refund, unavailable payment, different card, an error or no confirmation: check history and involve the lead or Toast Care. Never run another payment as a workaround.', 'Segundo reembolso, pago no disponible, otra tarjeta, error o sin confirmación: revisa el historial y llama al encargado o a Toast Care. Nunca hagas otro cobro para arreglarlo.'],
    },
    {
        id: 'refund-marketplace', cat: 'refunds', source: 'manual', page: 17,
        title: ['DoorDash / Uber Eats / Grubhub refund', 'Reembolso de DoorDash / Uber Eats / Grubhub'],
        keywords: ['doordash', 'uber eats', 'grubhub', 'marketplace', 'third party', 'delivery refund', 'app refund', 'reembolso de app', 'terceros', 'doordash order', 'uber eats order', 'app order', 'refund doordash', 'refund uber'],
        steps: [
            ['Ask who took the payment. An order placed and paid in a marketplace app is refunded by that partner, not Toast.', 'Pregunta quién cobró. Una orden pagada en una app de terceros la reembolsa esa app, no Toast.'],
            ['Direct the guest to Help in the original app. Contact partner support for changes.', 'Dile al cliente que use Ayuda en la app donde pidió. Para cambios contacta el soporte de esa app.'],
            ['Order not made yet and we can\'t fill it? See "Cancel a DoorDash / Uber Eats order we can\'t make" before canceling.', '¿La orden no se ha hecho y no podemos? Ve "Cancelar una orden de DoorDash / Uber Eats que no podemos hacer" antes de cancelar.'],
        ],
        warn: ['Do not pay cash or refund again through Toast.', 'No des efectivo ni reembolses otra vez por Toast.'],
    },

    // ── PAYMENTS & TIPS ─────────────────────────────────────────────────
    {
        id: 'wrong-tender', cat: 'payments', source: 'manual', page: 8, perm: '3.8',
        title: ['Cash was tapped instead of card (wrong payment type)', 'Se marcó efectivo en vez de tarjeta (forma de pago equivocada)'],
        path: ['Order Manager › Paid or Closed › check › Pay › payment › Void', 'Order Manager › Paid o Closed › cuenta › Pay › pago › Void'],
        keywords: ['wrong tender', 'cash instead of card', 'wrong payment', 'card instead of cash', 'forma de pago', 'efectivo en vez de tarjeta'],
        steps: [
            ['Find the closed check › Pay › select the cash payment › Void. Confirm and enter the reason.', 'Busca la cuenta cerrada › Pay › escoge el pago en efectivo › Void. Confirma y pon el motivo.'],
            ['If no cash changed hands, do NOT take money out of the drawer.', 'Si no se dio efectivo, NO saques dinero de la caja.'],
            ['Check the balance is due again. With the guest present, take the correct payment ONCE. Verify zero due and give the corrected receipt.', 'Revisa que vuelva a haber saldo. Con el cliente presente, cobra el pago correcto UNA vez. Revisa que quede en cero y da el recibo corregido.'],
        ],
        tips: [['Void works same-day before settlement. Already settled or a prior day? Use Refund.', 'Anular funciona el mismo día antes de liquidar. ¿Ya se liquidó o es otro día? Usa Reembolso.']],
    },
    {
        id: 'wrong-card', cat: 'payments', source: 'manual', page: 8, perm: '3.8',
        title: ['Wrong card or wrong amount charged', 'Se cobró a la tarjeta equivocada o la cantidad equivocada'],
        keywords: ['wrong card', 'wrong amount', 'overcharged', 'charged wrong', 'adjust', 'tarjeta equivocada', 'cantidad equivocada', 'cobro de mas'],
        steps: [
            ['Open Order Manager › Paid or Closed › select check › Pay. Check the payment row: date, amount, tip and last four digits.', 'Abre Order Manager › Paid o Closed › escoge la cuenta › Pay. Revisa la línea del pago: fecha, cantidad, propina y últimos 4.'],
            ['Wrong card: confirm the guest has another way to pay first. Select the payment › Void (or Adjust on an eligible closed card check). Confirm only if the screen describes the reversal you intend. Verify the balance, then take payment again.', 'Tarjeta equivocada: primero confirma que el cliente tiene otra forma de pagar. Escoge el pago › Void (o Adjust si se puede). Confirma solo si la pantalla dice lo que quieres hacer. Revisa el saldo y vuelve a cobrar.'],
            ['Food changed: on an eligible same-day check, Update the items, then Pay › select the card payment › Adjust if offered. Get the guest\'s consent for any increase.', 'Cambió la comida: en una cuenta del mismo día, Update los platillos, luego Pay › escoge el pago con tarjeta › Adjust si aparece. Pide permiso al cliente para cualquier aumento.'],
        ],
        warn: ['If "Pending" or "Backgrounded" shows on the payment, stop — see "Toast is offline / pending card". If the guest left or the screen disagrees, call the lead.', 'Si el pago dice "Pending" o "Backgrounded", detente — ve "Toast está sin internet / tarjeta pendiente". Si el cliente se fue o la pantalla no cuadra, llama al encargado.'],
    },
    {
        id: 'tip-adjust', cat: 'payments', source: 'manual', page: 8,
        title: ['Fix a tip on a card payment', 'Corregir una propina en un pago con tarjeta'],
        path: ['Check › Pay › select payment › Tip', 'Cuenta › Pay › escoge el pago › Tip'],
        keywords: ['tip', 'wrong tip', 'adjust tip', 'edit tip', 'tip field', 'propina', 'corregir propina', 'change tip', 'cambiar propina', 'add tip', 'add a tip', 'tip after', 'tip after paid', 'agregar propina'],
        steps: [
            ['Verify what the guest wanted.', 'Confirma lo que quería el cliente.'],
            ['In Pay select the correct payment and the Tip field. Enter the corrected tip.', 'En Pay escoge el pago correcto y el campo Tip. Escribe la propina correcta.'],
            ['Check the full total, then finish and close.', 'Revisa el total completo, termina y cierra.'],
        ],
        tips: [['Already settled? Use Refund › Tip only for an over-tip.', '¿Ya se liquidó? Usa Refund › Tip only si dejó de más.']],
    },
    {
        id: 'take-payment', cat: 'payments', source: 'manual', page: 13, perm: '1.6 / 3.11',
        title: ['Take payment — cash, card, two cards, partial', 'Cobrar — efectivo, tarjeta, dos tarjetas, parcial'],
        keywords: ['take payment', 'pay', 'cash', 'card', 'two cards', 'two tenders', 'split payment', 'prepaid card', 'partial', 'cobrar', 'pago', 'dos tarjetas'],
        steps: [
            ['Read the amount due before tapping a payment type.', 'Lee el total antes de tocar la forma de pago.'],
            ['Cash: Pay › enter the amount received › Cash (or a quick-cash key — those keys mean cash RECEIVED). Count back the change shown. Finish the receipt and close the drawer.', 'Efectivo: Pay › escribe lo que te dieron › Cash (o una tecla rápida — esas teclas son el efectivo RECIBIDO). Cuenta el cambio que muestra. Termina el recibo y cierra la caja.'],
            ['Card or wallet: Pay › check Amount tendered › guest inserts or taps. Let the guest choose tip and receipt. Confirm no balance remains.', 'Tarjeta o celular: Pay › revisa Amount tendered › el cliente inserta o acerca. Que el cliente escoja propina y recibo. Confirma que no quede saldo.'],
            ['Two payments: for $10 cash on a $28 check, enter $10 under Amount tendered and tap Cash; then process only the $18 left by card. Two cards: enter the first share BEFORE the first tap.', 'Dos pagos: para $10 en efectivo de una cuenta de $28, escribe $10 en Amount tendered y toca Cash; luego cobra solo los $18 que faltan con tarjeta. Dos tarjetas: escribe la primera parte ANTES de acercar la primera.'],
            ['Prepaid card approved for only part: select Pay Remaining Balance and collect the rest another way. Don\'t rerun the original amount.', 'Tarjeta prepagada que solo pasa una parte: toca Pay Remaining Balance y cobra el resto de otra forma. No vuelvas a pasar la cantidad original.'],
        ],
        say: ['Questionable bill: "I\'m sorry, we can\'t accept this bill. Do you have another way to pay?"', 'Billete dudoso: "Lo siento, no podemos aceptar este billete. ¿Tiene otra forma de pagar?"'],
        warn: ['Never pick a different payment type just to close an unpaid check.', 'Nunca escojas otra forma de pago solo para cerrar una cuenta sin pagar.'],
    },
    {
        id: 'charged-twice', cat: 'payments', source: 'manual', page: 13,
        title: ['Guest says they were charged twice', 'El cliente dice que le cobraron dos veces'],
        keywords: ['charged twice', 'double charge', 'duplicate charge', 'pending', 'bank hold', 'cobrado dos veces', 'cobro doble', 'duplicado'],
        steps: [
            ['Find both entries using amount, time and last four digits. Compare check numbers and payment status.', 'Busca los dos cobros por cantidad, hora y últimos 4. Compara números de cuenta y estado del pago.'],
            ['A pending bank hold alone does NOT prove a duplicate sale.', 'Un cargo pendiente del banco por sí solo NO prueba un cobro doble.'],
            ['If two real charges are verified, correct only the duplicate: same-day still reversible → Void; settled → Refund.', 'Si de verdad hay dos cobros, corrige solo el duplicado: mismo día y se puede → Void; ya liquidado → Refund.'],
        ],
        say: ['"Let me confirm what went through before we try again."', '"Déjeme confirmar qué pasó antes de intentar otra vez."'],
    },
    {
        id: 'card-declined', cat: 'payments', source: 'manual', page: 13,
        title: ['Card declined, pending or not sure it went through', 'Tarjeta rechazada, pendiente o no sabes si pasó'],
        keywords: ['declined', 'card declined', 'pending', 'backgrounded', 'did it go through', 'rechazada', 'pendiente', 'paso o no'],
        steps: [
            ['Confirm the result on the ORIGINAL terminal before asking the guest to present the card again.', 'Confirma el resultado en la terminal ORIGINAL antes de pedir la tarjeta otra vez.'],
            ['Declined: check whether part was paid, then ask for another payment.', 'Rechazada: revisa si se pagó una parte y pide otra forma de pago.'],
            ['Pending, Backgrounded or unclear: do NOT retry. Check ⋮ › Device Status › Queues (see "Toast is offline").', 'Pending, Backgrounded o no está claro: NO lo vuelvas a pasar. Revisa ⋮ › Device Status › Queues (ve "Toast está sin internet").'],
        ],
        say: ['"Let me confirm what went through before we try again."', '"Déjeme confirmar qué pasó antes de intentar otra vez."'],
    },

    // ── DISCOUNTS, COMPS & TAX ──────────────────────────────────────────
    {
        id: 'discount', cat: 'discounts', source: 'manual', page: 11, perm: '3.1',
        title: ['Comp a dish or apply a discount / promotion', 'Dar cortesía o poner un descuento / promoción'],
        path: ['Select line › Discount Item  —  or  check ••• › Discount', 'Escoge la línea › Discount Item  —  o  cuenta ••• › Discount'],
        keywords: ['discount', 'comp', 'free', 'promo', 'promotion', 'coupon', 'employee meal', 'percent off', 'descuento', 'cortesia', 'gratis', 'promocion', 'cupon', 'employee discount', 'descuento de empleado', 'comida de empleado'],
        steps: [
            ['One item: select the line › Discount Item (or Discount). Pick the approved discount. Enter dollars or percent only if prompted — check the unit.', 'Un platillo: escoge la línea › Discount Item (o Discount). Escoge el descuento aprobado. Pon dólares o porcentaje solo si lo pide — revisa la unidad.'],
            ['Several items: check\'s three dots › Discount › Select Items, choose only eligible items, then the discount. Whole order: select Entire check.', 'Varios platillos: tres puntos de la cuenta › Discount › Select Items, escoge solo los que aplican y luego el descuento. Toda la orden: Entire check.'],
            ['Approve with YOUR passcode if prompted and enter the reason. Verify the discount line, tax and new total. Fully comped? Finish the zero-balance check with the close action.', 'Aprueba con TU código si lo pide y pon el motivo. Revisa la línea del descuento, impuesto y total. ¿Cortesía completa? Cierra la cuenta en cero con la opción de cerrar.'],
        ],
        tips: [
            ['Remove a mistaken discount: select the discounted line and tap the same Discount control again. Check it disappeared.', 'Quitar un descuento por error: escoge la línea con descuento y toca el mismo botón de Discount otra vez. Revisa que se quitó.'],
            ['A discount changes the price; a void removes a mistaken line. For money already collected, check the payment before promising a credit.', 'Un descuento cambia el precio; anular quita una línea por error. Si ya se cobró, revisa el pago antes de prometer un crédito.'],
        ],
        say: ['"Let me check which items qualify before I apply that offer."', '"Déjeme revisar qué platillos aplican antes de poner esa oferta."'],
    },
    {
        id: 'tax-exempt', cat: 'discounts', source: 'manual', page: 11, perm: '3.28',
        title: ['Tax-exempt purchase (before paying)', 'Compra exenta de impuestos (antes de pagar)'],
        path: ['Check ••• › Tax exempt', 'Cuenta ••• › Tax exempt'],
        keywords: ['tax exempt', 'no tax', 'exemption', 'nonprofit', 'church', 'school', 'exento', 'sin impuesto'],
        steps: [
            ['Follow the store\'s exemption documentation procedure first.', 'Primero sigue el procedimiento de documentos de exención.'],
            ['On the check choose the three dots › Tax exempt. Enter the exemption number and confirm. Verify the tax line.', 'En la cuenta toca los tres puntos › Tax exempt. Escribe el número de exención y confirma. Revisa la línea del impuesto.'],
            ['Collect any remaining amount due. To undo: uncheck Tax exempt › Remove › Okay.', 'Cobra lo que falte. Para deshacer: quita Tax exempt › Remove › Okay.'],
        ],
    },
    {
        id: 'service-charge', cat: 'discounts', source: 'manual', page: 11, perm: '1.10',
        title: ['Add or change a service charge', 'Agregar o cambiar un cargo de servicio'],
        keywords: ['service charge', 'fee', 'catering fee', 'cargo', 'cargo de servicio'],
        steps: [
            ['Use Service charge in the check details or the check menu.', 'Usa Service charge en los detalles o el menú de la cuenta.'],
            ['Look at the selected charges and change only an authorized one.', 'Revisa los cargos marcados y cambia solo uno autorizado.'],
            ['Check automatic fees again after changing the dining option or splitting.', 'Revisa los cargos automáticos otra vez después de cambiar la opción o dividir.'],
        ],
    },

    // ── GIFT CARDS & REWARDS ────────────────────────────────────────────
    {
        id: 'gift-balance', cat: 'giftcards', source: 'manual', page: 14,
        title: ['Check a gift card balance or add money (reload)', 'Revisar saldo o recargar una tarjeta de regalo'],
        path: ['Order screen › Gift Cards › Balance Inquiry / Add Value ($)', 'Pantalla de órdenes › Gift Cards › Balance Inquiry / Add Value ($)'],
        keywords: ['gift card', 'balance', 'reload', 'add value', 'add money', 'tarjeta de regalo', 'saldo', 'recargar'],
        steps: [
            ['Balance: Order screen › Gift Cards › Balance Inquiry. Swipe, scan or enter the number. Tell the guest the balance privately and tap Done.', 'Saldo: pantalla de órdenes › Gift Cards › Balance Inquiry. Pasa, escanea o escribe el número. Dile el saldo al cliente en privado y toca Done.'],
            ['Reload: Gift Cards › Add Value ($). Enter the amount › Next. Identify the card and confirm the masked number. Collect payment and give the receipt.', 'Recargar: Gift Cards › Add Value ($). Escribe la cantidad › Next. Identifica la tarjeta y confirma el número oculto. Cobra y da el recibo.'],
            ['Check the balance after payment if needed — a reload showing on a check does NOT mean the money was collected.', 'Revisa el saldo después de cobrar si hace falta — que la recarga salga en la cuenta NO significa que ya se cobró.'],
        ],
    },
    {
        id: 'gift-sell', cat: 'giftcards', source: 'manual', page: 14,
        title: ['Sell a new gift card (physical or digital)', 'Vender una tarjeta de regalo nueva (física o digital)'],
        path: ['Gift Cards › Sell Card', 'Gift Cards › Sell Card'],
        keywords: ['sell gift card', 'new gift card', 'egift', 'digital gift card', 'vender tarjeta de regalo', 'tarjeta digital'],
        steps: [
            ['Physical: Gift Cards › Sell Card › amount › Classic Gift Card (if offered) › Next. Swipe, scan or enter the new card number › Done. Collect payment BEFORE handing over the card.', 'Física: Gift Cards › Sell Card › cantidad › Classic Gift Card (si aparece) › Next. Pasa, escanea o escribe el número › Done. Cobra ANTES de entregar la tarjeta.'],
            ['Digital: Sell Card › amount › eGift Card › Next. Verify the recipient\'s email or mobile number and delivery timing. Complete the prompts and collect payment.', 'Digital: Sell Card › cantidad › eGift Card › Next. Confirma el correo o celular de quien la recibe y cuándo se manda. Termina los pasos y cobra.'],
        ],
        warn: ['Typo in the email/number? Stop before selling another card. Mistaken sale, lost card or balance correction: keep the check number and escalate — avoid duplicate reloads.', '¿Error en el correo/número? Detente antes de vender otra. Venta por error, tarjeta perdida o corrección de saldo: guarda el número de cuenta y avísale al encargado — evita recargas dobles.'],
    },
    {
        id: 'gift-pay', cat: 'giftcards', source: 'manual', page: 14,
        title: ['Pay with a gift card', 'Pagar con tarjeta de regalo'],
        path: ['Pay › Gift card (sometimes under Other payments)', 'Pay › Gift card (a veces en Other payments)'],
        keywords: ['pay with gift card', 'redeem gift card', 'use gift card', 'pagar con tarjeta de regalo', 'usar tarjeta de regalo'],
        steps: [
            ['Open the food check › Pay › Gift card (sometimes under Other payments).', 'Abre la cuenta › Pay › Gift card (a veces en Other payments).'],
            ['Scan, swipe or enter the number. Verify the amount to charge and the remaining card balance, then select Charge.', 'Escanea, pasa o escribe el número. Revisa cuánto se cobra y el saldo que queda, luego Charge.'],
            ['Collect any remaining check balance another way and offer a receipt.', 'Cobra lo que falte de otra forma y ofrece el recibo.'],
        ],
    },
    {
        id: 'rewards', cat: 'giftcards', source: 'manual', page: 15,
        title: ['Look up, earn or redeem loyalty rewards', 'Buscar, ganar o canjear recompensas'],
        path: ['Order screen › Rewards › Look Up Customer', 'Pantalla de órdenes › Rewards › Look Up Customer'],
        keywords: ['rewards', 'loyalty', 'points', 'redeem', 'look up customer', 'missed points', 'recompensas', 'puntos', 'canjear'],
        steps: [
            ['Ask before redeeming — the guest may want to save the points.', 'Pregunta antes de canjear — el cliente puede querer guardar sus puntos.'],
            ['Order screen › Rewards › Look Up Customer (or Rewards on the payment screen). Search the guest\'s phone number or email.', 'Pantalla de órdenes › Rewards › Look Up Customer (o Rewards en la pantalla de pago). Busca por teléfono o correo.'],
            ['Verify the account discreetly. More than one? Ask for another detail. Wrong one? Use Switch Customer.', 'Confirma la cuenta con discreción. ¿Hay más de una? Pide otro dato. ¿La equivocada? Usa Switch Customer.'],
            ['Earn only: attach the account and complete payment. Redeem: read the offer, select Redeem, confirm any required item, check the reward line and new amount due, then take payment.', 'Solo ganar: liga la cuenta y cobra. Canjear: lee la oferta, toca Redeem, confirma el platillo si lo pide, revisa la línea y el nuevo total, y cobra.'],
        ],
        tips: [
            ['No reward available: check the guest, location, eligible items and other discounts. The Gift Card button does NOT redeem loyalty points.', 'No sale la recompensa: revisa el cliente, sucursal, platillos que aplican y otros descuentos. El botón de Gift Card NO canjea puntos.'],
            ['Missed points after closing: give the itemized receipt and record the date, check number and issue for follow-up. Never reopen a completed sale or make a second account to add points.', 'Faltaron puntos después de cerrar: da el recibo detallado y apunta fecha, número de cuenta y problema. Nunca reabras una venta ni hagas otra cuenta para agregar puntos.'],
        ],
        say: ['"I found your account. Would you like to use this reward today or save it?"', '"Encontré su cuenta. ¿Quiere usar esta recompensa hoy o guardarla?"'],
    },

    // ── PICKUP & ONLINE ─────────────────────────────────────────────────
    {
        id: 'schedule-pickup', cat: 'online', source: 'manual', page: 16,
        title: ['Schedule a future pickup order at the register', 'Programar una orden para recoger más tarde en la caja'],
        path: ['Check ••• › Schedule order', 'Cuenta ••• › Schedule order'],
        keywords: ['schedule', 'future order', 'pickup later', 'scheduled order', 'catering pickup', 'programar', 'para mas tarde', 'recoger'],
        steps: [
            ['Enter the order, guest name and verified contact details. Choose the correct dining option. In the check\'s three dots select Schedule (Schedule order).', 'Marca la orden, nombre y datos de contacto. Escoge la opción correcta. En los tres puntos de la cuenta toca Schedule (Schedule order).'],
            ['Set the preparation time › Next. Select the pickup date and time › Select. Read back both. (20-min prep for a 6:00 pickup = 5:40 kitchen start.)', 'Pon el tiempo de preparación › Next. Escoge fecha y hora para recoger › Select. Repite las dos. (20 min de preparación para recoger a las 6:00 = la cocina empieza 5:40.)'],
            ['Check the scheduled time at the top of the check. Take prepayment if appropriate, or Send for payment at pickup. Confirm it appears in Scheduled and tell the next shift.', 'Revisa la hora arriba de la cuenta. Cobra por adelantado si aplica, o Send para cobrar al recoger. Confirma que aparece en Scheduled y avísale al siguiente turno.'],
        ],
    },
    {
        id: 'orders-hub', cat: 'online', source: 'manual', page: 16, perm: '1.5',
        title: ['Find or manage a pickup / online order (Orders Hub)', 'Buscar o manejar una orden para recoger / en línea (Orders Hub)'],
        path: ['Toast logo › Orders Hub', 'Logo de Toast › Orders Hub'],
        keywords: ['orders hub', 'online order', 'pickup order', 'needs approval', 'fire now', 'order ready', 'cant find order', 'orden en linea', 'para recoger', 'no encuentro la orden', 'order ready', 'mark ready', 'ready', 'fire now', 'not showing', 'didnt come through'],
        steps: [
            ['Ask where the guest ordered and which DD Mau location they picked. Check the pickup time before sending anything to the kitchen.', 'Pregunta dónde pidió el cliente y qué sucursal de DD Mau escogió. Revisa la hora antes de mandar algo a la cocina.'],
            ['Needs approval: Toast logo › Orders Hub › Needs Approval. Review time, food, notes and availability, then Approve.', 'Necesita aprobación: logo de Toast › Orders Hub › Needs Approval. Revisa hora, comida, notas y disponibilidad, luego Approve.'],
            ['Guest arrives early: Scheduled › select order › Fire Now — only when the kitchen agrees to start early. Confirm it moved to Active and the slip printed.', 'El cliente llegó temprano: Scheduled › escoge la orden › Fire Now — solo si la cocina está de acuerdo. Confirma que pasó a Active y salió el ticket.'],
            ['Food ready: in Active verify every bag, drink, sauce and label. Tap Order Ready only when complete (it may text the guest). At pickup match name and number, check payment, collect any balance and select Complete.', 'Comida lista: en Active revisa cada bolsa, bebida, salsa y etiqueta. Toca Order Ready solo cuando esté completa (puede mandarle mensaje al cliente). Al recoger revisa nombre y número, el pago, cobra lo que falte y toca Complete.'],
        ],
        warn: ['Can\'t find it? Check Scheduled, Needs Approval, Active, Order Ready AND Completed. Verify the location and confirmation with the guest. Search the payment before entering any replacement order.', '¿No la encuentras? Revisa Scheduled, Needs Approval, Active, Order Ready Y Completed. Confirma la sucursal y la confirmación con el cliente. Busca el pago antes de hacer otra orden.'],
    },
    {
        id: 'find-scheduled', cat: 'online', source: 'manual', page: 16,
        title: ['See scheduled orders / find an order that is not showing up', 'Ver órdenes programadas / encontrar una orden que no aparece'],
        path: ['Toast logo › Orders Hub › Scheduled', 'Logo de Toast › Orders Hub › Scheduled'],
        keywords: ['scheduled', 'scheduled orders', 'scheduled order', 'future orders', 'order for later', 'order for tomorrow', 'tomorrow', 'not showing up', 'cant find order', 'missing order', 'where is the order', 'lost order', 'ordenes programadas', 'orden para mañana', 'no aparece', 'no encuentro la orden'],
        steps: [
            ['Ask where the guest ordered (register, website, phone, DoorDash/Uber), which DD Mau location they picked, the name, the confirmation and the pickup time.', 'Pregunta dónde ordenó el cliente (caja, página web, teléfono, DoorDash/Uber), qué sucursal de DD Mau escogió, el nombre, la confirmación y la hora de recoger.'],
            ['Future orders: Toast logo › Orders Hub › Scheduled. Tap the order to see the pickup time and food.', 'Órdenes para después: Logo de Toast › Orders Hub › Scheduled. Toca la orden para ver la hora y la comida.'],
            ['Not there? Check every Orders Hub tab: Scheduled, Needs Approval, Active, Order Ready and Completed.', '¿No está? Revisa cada pestaña de Orders Hub: Scheduled, Needs Approval, Active, Order Ready y Completed.'],
            ['Still not there: Quick Order › All checks (Open, Paid and Closed). An older order: Manager Activities › Find Checks and search the pickup date (the fulfillment date), name or the card\'s last four.', 'Si no aparece: Quick Order › All checks (Open, Paid y Closed). Una orden más vieja: Manager Activities › Find Checks y busca la fecha de recoger, el nombre o los últimos cuatro de la tarjeta.'],
            ['Make sure it was not placed at the OTHER DD Mau location. Call that store before promising anything.', 'Asegúrate de que no la hicieron en la OTRA sucursal de DD Mau. Llama a esa tienda antes de prometer nada.'],
            ['Search the payment before you enter a replacement order, so the guest is not charged twice.', 'Busca el pago antes de meter una orden de reemplazo, para no cobrarle dos veces al cliente.'],
        ],
        tips: [['Fire Now sends a scheduled order to the kitchen right away — only when you mean to start cooking.', 'Fire Now manda una orden programada a la cocina en ese momento — solo cuando de verdad quieras empezar a cocinar.']],
    },
    {
        id: 'phone-pickup', cat: 'online', source: 'manual', page: 23,
        title: ['Take a phone order for pickup (now or later)', 'Tomar una orden por teléfono para recoger (ahora o más tarde)'],
        path: ['Quick Order › Dining option › Takeout / Pickup', 'Quick Order › Dining option › Takeout / Pickup'],
        keywords: ['phone order', 'call in', 'phone', 'caller', 'pickup', 'take out', 'telefono', 'llamada', 'por telefono', 'para recoger'],
        steps: [
            ['Confirm which DD Mau location the caller wants. Get a callback number, pickup or delivery, and the time. Check for an existing order before entering a new one.', 'Confirma qué sucursal de DD Mau quiere. Pide un número para regresar la llamada, si es para recoger o entrega, y la hora. Revisa si ya existe una orden antes de hacer otra.'],
            ['Quick Order › Dining option › Takeout or Pickup. Add the guest details in the fields offered. Use a short pickup name — keep phone numbers OUT of printed food notes.', 'Quick Order › Dining option › Takeout o Pickup. Pon los datos del cliente en los campos que aparecen. Usa un nombre corto — NO pongas teléfonos en las notas que se imprimen.'],
            ['For later: use Schedule order before sending (see "Schedule a future pickup order"). For now: quote the current wait and read back the order.', 'Para más tarde: usa Schedule order antes de mandar (ve "Programar una orden para recoger"). Para ahora: di el tiempo de espera actual y repite la orden.'],
            ['Use the approved payment method. If pay-at-pickup is allowed, use Send when available and tell expo the order is UNPAID. If blocked, get the lead. Verify payment at pickup.', 'Usa la forma de pago aprobada. Si se permite pagar al recoger, usa Send si aparece y dile a expo que NO está pagada. Si no deja, llama al encargado. Cobra al recoger.'],
        ],
    },
    {
        id: 'phone-delivery', cat: 'online', source: 'manual', page: 23,
        title: ['Take a phone order for Toast Delivery', 'Tomar una orden por teléfono con entrega de Toast'],
        path: ['Dining option › Toast Delivery Services', 'Dining option › Toast Delivery Services'],
        keywords: ['phone delivery', 'delivery by phone', 'toast delivery', 'address', 'driver tip', 'entrega por telefono', 'direccion', 'propina repartidor', 'wrong address', 'address change', 'delivery address', 'change address', 'direccion equivocada'],
        steps: [
            ['Only when phone delivery is enabled and approved at this location.', 'Solo si la entrega por teléfono está activada y aprobada en esta sucursal.'],
            ['Choose the Toast Delivery Services dining option specifically — a generic Delivery button may not request a driver. Enter the phone number, verify the guest, then confirm street, unit, city, ZIP and drop-off instructions.', 'Escoge específicamente la opción Toast Delivery Services — un botón genérico de Delivery puede no pedir repartidor. Escribe el teléfono, confirma al cliente y luego calle, número de depto., ciudad, código postal e instrucciones de entrega.'],
            ['Follow the contact and consent prompts › Done. Read any suggested address back to the caller. If validation fails, offer pickup or an approved alternative — never substitute a nearby address.', 'Sigue los avisos de contacto y permiso › Done. Léele al cliente la dirección sugerida. Si no la valida, ofrece recoger u otra opción aprobada — nunca pongas una dirección cercana.'],
            ['Add the items. Read back delivery fees, total and estimated time. Ask "Would you like to add a tip for the driver?" — include it in the original authorization.', 'Agrega los platillos. Repite el cargo de entrega, total y tiempo estimado. Pregunta "¿Quiere agregar propina para el repartidor?" — inclúyela en el mismo cobro.'],
            ['On Pay use the approved card workflow (digital receipts off: enter the tip before Credit; on: use the tip prompt). Never write down or store card information.', 'En Pay usa el proceso de tarjeta aprobado (sin recibo digital: pon la propina antes de Credit; con recibo digital: usa el aviso de propina). Nunca apuntes ni guardes datos de tarjetas.'],
            ['Verify payment and find the delivery in Orders Hub. Confirm the driver status ("Where is the driver?"). No dispatch showing? Investigate the existing order before entering anything else.', 'Confirma el pago y busca la entrega en Orders Hub. Revisa al repartidor ("¿Dónde está el repartidor?"). ¿No aparece? Investiga la orden antes de hacer otra.'],
        ],
        warn: ['Address changed after submitting? Pause the handoff and contact the delivery provider through the approved support channel. A changed note or handwritten bag label does NOT change the delivery route.', '¿Cambió la dirección después de mandarla? Detén la entrega y contacta al proveedor por el canal de soporte aprobado. Cambiar la nota o escribir en la bolsa NO cambia la ruta.'],
    },
    {
        id: 'where-driver', cat: 'online', source: 'manual', page: 24,
        title: ['Where is the driver? Track, replace or cancel a Toast delivery', '¿Dónde está el repartidor? Rastrear, cambiar o cancelar una entrega de Toast'],
        path: ['Orders Hub › Active or Order Ready › select order', 'Orders Hub › Active u Order Ready › escoge la orden'],
        keywords: ['driver', 'where is driver', 'late driver', 'redispatch', 'cancel delivery', 'no driver', 'eta', 'doordash drive', 'uber direct', 'repartidor', 'donde esta el repartidor', 'entrega', 'cancelar entrega', 'never came', 'driver no show', 'late', 'tarde', 'llega tarde', 'repartidor tarde'],
        steps: [
            ['Check the order source: a driver with a DoorDash or Uber bag may be delivering a DD Mau website order. Look for Toast Delivery Services in the order details.', 'Revisa de dónde vino la orden: un repartidor con bolsa de DoorDash o Uber puede estar entregando una orden de la página de DD Mau. Busca Toast Delivery Services en los detalles.'],
            ['Orders Hub › Active or Order Ready › select the order. Match guest, address and check. Note the provider order number for support. Look at delivery status separately from payment status.', 'Orders Hub › Active u Order Ready › escoge la orden. Revisa cliente, dirección y cuenta. Apunta el número de orden del proveedor para soporte. Revisa la entrega aparte del pago.'],
            ['"Driver Requested" = assignment pending. Assigned driver: check the ETA and listed number; call from the restaurant phone registered with Toast. Can\'t reach them? Contact provider support.', '"Driver Requested" = todavía no asignan. Repartidor asignado: revisa la hora estimada y su número; llama desde el teléfono del restaurante registrado en Toast. ¿No contesta? Contacta al soporte del proveedor.'],
            ['"Here for Pickup": verify the driver\'s live order number before releasing EVERY bag. "Dropping off": check the ETA. Marked Delivered but disputed: record the timeline and contact the provider.', '"Here for Pickup": revisa el número de orden en vivo del repartidor antes de entregar CADA bolsa. "Dropping off": revisa la hora estimada. Dice Delivered pero el cliente no lo recibió: apunta los tiempos y contacta al proveedor.'],
            ['Need a replacement driver: confirm the guest still wants delivery and the food is here; agree on any remake first. With approval, select the order › Redispatch ONCE and verify the new request (extra fees and driver tip may apply). Don\'t cancel just to swap drivers.', 'Necesitas otro repartidor: confirma que el cliente todavía quiere entrega y que la comida está aquí; acuerden si se rehace. Con aprobación, escoge la orden › Redispatch UNA vez y revisa la nueva solicitud (puede haber cargos extra y propina). No canceles solo para cambiar de repartidor.'],
            ['Guest wants pickup instead: check whether the driver already has the food. If eligible, Order Manager › order › three dots › Cancel delivery. Review fees, confirm, then handle payment and pickup separately.', 'El cliente prefiere recoger: revisa si el repartidor ya tiene la comida. Si se puede, Order Manager › orden › tres puntos › Cancel delivery. Revisa cargos, confirma y maneja el pago y la recogida aparte.'],
            ['Guest wants to cancel everything: stop production and dispatch where possible, then check the original payment ("Cancel a whole order"). Confirm each outcome before telling the guest it\'s canceled.', 'El cliente quiere cancelar todo: detén la cocina y la entrega si se puede y revisa el pago ("Cancelar una orden completa"). Confirma cada paso antes de decirle que está cancelada.'],
        ],
        say: ['"I\'m checking whether your driver has picked up the order. I\'ll confirm the next step with you before we send a replacement."', '"Estoy revisando si su repartidor ya recogió la orden. Le confirmo el siguiente paso antes de mandar otra."'],
    },
    {
        id: 'marketplace-cancel', cat: 'online', source: 'manual', page: 25,
        title: ['Cancel a DoorDash / Uber Eats order we can\'t make', 'Cancelar una orden de DoorDash / Uber Eats que no podemos hacer'],
        path: ['Order › Update › three dots › Void Order', 'Orden › Update › tres puntos › Void Order'],
        keywords: ['cancel doordash', 'cancel uber eats', 'marketplace', 'third party', 'cannot make order', 'app order', 'grubhub', 'cancelar doordash', 'cancelar uber', 'no podemos hacer', 'orden de app'],
        steps: [
            ['Ask "Did you order through DD Mau or through a delivery app?" This is ONLY for a full cancellation of an eligible direct DoorDash or Uber Eats integration order.', 'Pregunta "¿Pidió por DD Mau o por una app de entregas?" Esto es SOLO para cancelar completa una orden de DoorDash o Uber Eats integrada directo.'],
            ['Verify the platform, restaurant, check number and current status. Confirm it\'s an approved full cancellation. Call the prep stations and pull the printed slip and labels.', 'Revisa la plataforma, sucursal, número de cuenta y estado. Confirma que la cancelación completa está aprobada. Avísale a las estaciones y quita el ticket y las etiquetas.'],
            ['Open the order on the Toast POS › Update › upper-right three dots › Void Order. If it asks to clear the payment first: select the partner payment › Remove › Done.', 'Abre la orden en el POS › Update › tres puntos de arriba a la derecha › Void Order. Si pide quitar el pago primero: escoge el pago de la app › Remove › Done.'],
            ['Return to the same order › Update › three dots › Void Order and follow the prompts. If the first action already canceled it, STOP — don\'t repeat a completed void.', 'Regresa a la misma orden › Update › tres puntos › Void Order y sigue los pasos. Si la primera vez ya se canceló, DETENTE — no repitas una anulación.'],
            ['Verify it left the active list; confirm with the partner if unsure. The integration tells the partner to cancel and handles any guest refund — do NOT return cash or issue a second credit.', 'Revisa que ya no esté en la lista activa; confirma con la app si no estás seguro. La integración le avisa a la app y ella reembolsa al cliente — NO des efectivo ni otro crédito.'],
        ],
        tips: [
            ['Guest already canceled: check for an incoming cancellation or void before acting, and tell every cook directly — old tickets and labels can stay on the line.', 'El cliente ya canceló: revisa si llegó una cancelación antes de hacer algo, y avísale a cada cocinero — los tickets y etiquetas viejos pueden quedarse en la línea.'],
            ['Missing side or order already completed: use the app\'s guest Help process for that item. Don\'t void the whole order. Log any approved remake separately.', 'Falta un acompañante o la orden ya se completó: usa la Ayuda de la app para ese platillo. No anules toda la orden. Apunta aparte cualquier remake aprobado.'],
            ['Grubhub, another connector or an unexpected prompt: use partner support. If Update rings the order again, or the payment removal works but the cancel fails, STOP and escalate with both order numbers.', 'Grubhub, otra conexión o un aviso raro: usa el soporte de la app. Si Update vuelve a marcar la orden, o se quita el pago pero no se cancela, DETENTE y avísale al encargado con los dos números de orden.'],
        ],
        warn: ['Never use this for a Toast Delivery Services driver change. Confirm the source and your permission to void the payment before starting.', 'Nunca uses esto para cambiar un repartidor de Toast Delivery Services. Confirma de dónde vino y tu permiso para anular el pago antes de empezar.'],
    },

    // ── 86 & MENU ───────────────────────────────────────────────────────
    {
        id: 'catering-order', cat: 'catering', source: 'starter',
        title: ['Take a catering or big party order', 'Tomar un pedido de catering o de fiesta grande'],
        path: ['DD Mau app › Orders › Catering', 'App de DD Mau › Pedidos › Catering'],
        keywords: ['catering', 'cater', 'catering order', 'big order', 'party', 'party order', 'large order', 'event', 'trays', 'tray', 'office lunch', 'bandeja', 'bandejas', 'fiesta', 'evento', 'pedido grande'],
        steps: [
            ['Catering orders are taken in the DD Mau app, not rung on the register. Open Orders › Catering.', 'Los pedidos de catering se toman en la app de DD Mau, no en la caja. Abre Pedidos › Catering.'],
            ['Customer: pick the store, Pickup or Delivery, then name, phone, event date, time and how many guests.', 'Cliente: escoge la tienda, Recogida o Entrega, luego nombre, teléfono, fecha del evento, hora y cuántas personas.'],
            ['Delivery: type the full address and the miles from the store. The delivery fee fills in from the miles.', 'Entrega: escribe la dirección completa y las millas desde la tienda. La tarifa de entrega sale de las millas.'],
            ['Tap Next → Menu and add the trays. Anything not on the list goes in Custom Item (name + price).', 'Toca Siguiente → Menú y agrega las bandejas. Lo que no está en la lista va en Artículo Personalizado (nombre + precio).'],
            ['Review: plates and utensils, Special Notes (write any allergy here), and Exempt only if they gave a tax-exempt form.', 'Resumen: platos y cubiertos, Notas Especiales (escribe aquí cualquier alergia) y Exento solo si dieron su forma de exención.'],
            ['Tap Submit. If it asks "Are you sure?", the order breaks a catering rule (blacked-out day, outside the delivery times, too far, under the minimum). Tap Go back unless a manager OKs it.', 'Toca Enviar. Si pregunta "¿Seguro?", el pedido rompe una regla de catering (día bloqueado, fuera de horario, muy lejos, menos del mínimo). Toca Volver a menos que un gerente lo apruebe.'],
            ['To print it or change it later: History › tap the order › Print or Edit Order.', 'Para imprimirlo o cambiarlo después: Historial › toca el pedido › Imprimir o Editar Pedido.'],
        ],
        tips: [
            ['History shows "Not in Toast yet" until the Toast invoice for it exists, then "✓ In Toast #…". Amber means the app and Toast disagree — tap it to see what is different.', 'El Historial dice "No está en Toast" hasta que exista la factura de Toast, luego "✓ En Toast #…". Ámbar significa que la app y Toast no coinciden — tócalo para ver qué es diferente.'],
            ['A small pickup for later today? Ring it as a normal scheduled pickup instead.', '¿Un pedido pequeño para recoger hoy más tarde? Márcalo como pedido programado normal.'],
        ],
        warn: ['Never promise a blacked-out day or a delivery past the limit without the owner.', 'Nunca prometas un día bloqueado ni una entrega fuera del límite sin el dueño.'],
    },
    {
        id: 'catering-change', cat: 'catering', source: 'starter',
        title: ['Change a catering order after it was taken', 'Cambiar un pedido de catering ya tomado'],
        path: ['DD Mau app › Orders › Catering › History', 'App de DD Mau › Pedidos › Catering › Historial'],
        keywords: ['change catering', 'edit catering', 'catering change', 'more guests', 'add tray', 'catering not in toast', 'catering mismatch', 'cambiar catering', 'editar catering'],
        steps: [
            ['Open Orders › Catering › History and tap the order.', 'Abre Pedidos › Catering › Historial y toca el pedido.'],
            ['Tap Edit Order, make the change, then Update Order.', 'Toca Editar Pedido, haz el cambio y luego Actualizar Pedido.'],
            ['The Toast invoice does not change by itself. Tell whoever made the invoice so it gets the same change.', 'La factura de Toast no cambia sola. Avísale a quien hizo la factura para que haga el mismo cambio.'],
            ['Check the badge on the order: green ✓ In Toast means they match; amber lists what is still different.', 'Revisa la etiqueta del pedido: verde ✓ En Toast significa que coinciden; ámbar dice qué sigue diferente.'],
        ],
        tips: [['Wrong Toast invoice matched? Open the order and tap "Not this one, unlink", then "Link a Toast invoice".', '¿Se enlazó la factura equivocada? Abre el pedido y toca "No es este, desenlazar", luego "Enlazar una factura de Toast".']],
    },
    {
        id: 'eighty-six', cat: 'menu', source: 'manual', page: 18, perm: '5.2 / 5.1',
        title: ['86 an item (out of stock), limited quantity, or back in stock', 'Poner en 86 (agotado), cantidad limitada o regresar a disponible'],
        path: ['Press and hold the menu button › Enter Quick Edit › Inventory', 'Mantén presionado el botón del menú › Enter Quick Edit › Inventory'],
        keywords: ['86', 'out of stock', 'sold out', 'quick edit', 'limited quantity', 'back in stock', 'in stock', 'agotado', 'se acabo', 'cantidad limitada', 'disponible'],
        steps: [
            ['Confirm the count with the kitchen.', 'Confirma la cantidad con la cocina.'],
            ['Press and hold the menu item (or modifier) › Enter Quick Edit. Select the exact item.', 'Mantén presionado el platillo (o modificador) › Enter Quick Edit. Escoge el platillo exacto.'],
            ['In Inventory choose Out of stock to 86 it, Set quantity for a limited count, or In stock to bring it back.', 'En Inventory escoge Out of stock para 86, Set quantity para una cantidad limitada, o In stock para regresarlo.'],
            ['Tap Done › Save and continue when prompted. Check a second terminal: an 86\'d button is gray with a 0. Tell the line and review orders already accepted.', 'Toca Done › Save and continue cuando lo pida. Revisa otra terminal: el botón en 86 sale gris con un 0. Avísale a la línea y revisa órdenes ya aceptadas.'],
        ],
        tips: [
            ['Only tofu is out? Update the tofu options instead of disabling every bowl. Check separate buttons and delivery channels, and recheck when the kitchen restocks.', '¿Solo se acabó el tofu? Cambia las opciones de tofu en vez de apagar todos los bowls. Revisa otros botones y los canales de entrega, y vuelve a revisar cuando la cocina tenga otra vez.'],
            ['The DD Mau app\'s 86 Board and menu TVs pick this up from Toast on their own — give it a few minutes.', 'El Tablero 86 de la app de DD Mau y las teles del menú lo toman de Toast solos — dale unos minutos.'],
        ],
        warn: ['Quick Edit changes what EVERY employee can sell. Verify the location and menu group before saving.', 'Quick Edit cambia lo que TODOS pueden vender. Revisa la sucursal y el grupo del menú antes de guardar.'],
    },
    {
        id: 'menu-edit', cat: 'menu', source: 'manual', page: 18, perm: '5.7 / 5.8 / 5.9',
        title: ['Change a price or add a menu button (if authorized)', 'Cambiar un precio o agregar un botón al menú (si tienes permiso)'],
        keywords: ['change price', 'price', 'add menu item', 'new item', 'edit button', 'quick edit', 'cambiar precio', 'precio', 'platillo nuevo', 'agregar al menu'],
        steps: [
            ['Open the correct group and enter Quick Edit. Search for an existing item first and reuse it.', 'Abre el grupo correcto y entra a Quick Edit. Busca primero si ya existe y úsalo.'],
            ['Price correction: select the existing item and edit Price. Approved new item: use the add / new-item option, enter name, POS name and price, then review the fields shown.', 'Corregir precio: escoge el platillo y cambia Price. Platillo nuevo aprobado: usa la opción de agregar, escribe nombre, nombre en POS y precio, y revisa los campos.'],
            ['Finish with Done and the save prompt. Check the button, required choices and price on a second register, and that the item reaches the right printer and label station.', 'Termina con Done y guarda. Revisa el botón, las opciones y el precio en otra caja, y que el platillo salga en la impresora y estación de etiquetas correcta.'],
        ],
        tips: [['Just one guest\'s order? Use a special request instead. Add control or routing not available → stop and refer it to the menu lead.', '¿Solo para un cliente? Usa una petición especial. Si no aparece la opción de agregar o la ruta → detente y pásaselo al encargado del menú.']],
    },

    // ── OFFLINE, TERMINALS & READERS ────────────────────────────────────
    {
        id: 'offline-mode', cat: 'devices', source: 'manual', page: 19, perm: '1.15 (offline cards)',
        title: ['Toast is offline / internet down / pending cards', 'Toast está sin internet / se cayó el internet / tarjetas pendientes'],
        path: ['Top-right ⋮ › Device Status › Status / Queues', 'Arriba a la derecha ⋮ › Device Status › Status / Queues'],
        keywords: ['offline', 'offline mode', 'internet down', 'no internet', 'wifi', 'pending', 'backgrounded', 'outage', 'sin internet', 'se cayo el internet', 'pendiente'],
        steps: [
            ['Top-right ⋮ › Device Status › Status. Compare another terminal. Check Queues for pending prints and payments. Alert the shift lead and pick ONE expo coordinator.', 'Arriba a la derecha ⋮ › Device Status › Status. Compara con otra terminal. Revisa Queues para impresiones y pagos pendientes. Avísale al encargado y escojan UNA persona en expo.'],
            ['Keep each employee on the same terminal. Finish an order on the device where it began. Confirm slips with the kitchen; if paper fails, handwrite the order once and mark it when made.', 'Que cada empleado se quede en su misma terminal. Termina cada orden en la terminal donde empezó. Confirma los tickets con la cocina; si no imprime, escribe la orden a mano una vez y márcala cuando esté hecha.'],
            ['Use offline cards only when enabled and authorized. A pending receipt is NOT a bank approval. Keep merchant receipts secure and note the terminal and check number. Never write down card details.', 'Usa tarjetas sin internet solo si está activado y autorizado. Un recibo pendiente NO es aprobación del banco. Guarda los recibos del comercio y apunta terminal y número de cuenta. Nunca apuntes datos de tarjetas.'],
            ['Online orders: verify the original confirmation and check the assigned order device. Don\'t assume a missing ticket means the guest hasn\'t paid.', 'Órdenes en línea: revisa la confirmación original y la terminal asignada. No asumas que si no hay ticket el cliente no pagó.'],
            ['When service returns: check every affected terminal, let queues sync, match late tickets to the handwritten list before cooking, and compare totals and payment status. A declined backgrounded payment may reopen the check — collect another payment if the guest is there, otherwise escalate.', 'Cuando regrese: revisa cada terminal, deja que se sincronicen las colas, compara los tickets tarde con la lista a mano antes de cocinar, y revisa totales y pagos. Un pago pendiente rechazado puede reabrir la cuenta — cobra de otra forma si el cliente está, si no avísale al encargado.'],
        ],
        warn: ['Protect queued transactions: do NOT log out, clear data, uninstall, resync, power down, unplug network cables, reboot the router or force Capture during an outage. Use Switch User if needed.', 'Protege las transacciones en cola: NO cierres sesión, no borres datos, no desinstales, no resincronices, no apagues, no desconectes cables de red, no reinicies el router ni fuerces Capture durante la falla. Usa Switch User si hace falta.'],
        tips: [['Calling Toast? Have the location, device name, time, check number, printer, exact error and what you tried. Device Status › Device shows the device ID and Toast version. Toast Customer Care (US): (617) 682-0225.', '¿Vas a llamar a Toast? Ten la sucursal, nombre del aparato, hora, número de cuenta, impresora, el error exacto y lo que intentaste. Device Status › Device muestra el ID y la versión. Toast Customer Care (EE.UU.): (617) 682-0225.']],
    },
    {
        id: 'call-toast', cat: 'devices', source: 'manual', page: 19,
        title: ['Call Toast support (what to have ready)', 'Llamar al soporte de Toast (qué tener listo)'],
        keywords: ['toast support', 'call toast', 'toast phone number', 'toast care', 'customer care', 'help line', 'soporte de toast', 'llamar a toast', 'telefono de toast'],
        steps: [
            ['Toast Customer Care (US): (617) 682-0225.', 'Toast Customer Care (EE.UU.): (617) 682-0225.'],
            ['Before you call, write down: location, device name, time, check number, printer, the exact error and what you already tried.', 'Antes de llamar apunta: sucursal, nombre del aparato, hora, número de cuenta, impresora, el error exacto y lo que ya intentaste.'],
            ['Device ID and Toast version: top-right ⋮ › Device Status › Device.', 'ID del aparato y versión de Toast: arriba a la derecha ⋮ › Device Status › Device.'],
            ['Never give a passcode or a guest\'s full card number over the phone.', 'Nunca des un código ni el número completo de tarjeta de un cliente por teléfono.'],
        ],
    },
    {
        id: 'restart-terminal', cat: 'devices', source: 'starter',
        title: ['Terminal frozen — restart a Toast terminal or handheld', 'Terminal congelada — reiniciar una terminal o handheld de Toast'],
        keywords: ['frozen', 'stuck', 'restart', 'reboot', 'slow', 'black screen', 'handheld', 'congelada', 'reiniciar', 'lenta', 'pantalla negra'],
        steps: [
            ['First check ⋮ › Device Status › Queues. If payments or prints are pending, do NOT restart — see "Toast is offline".', 'Primero revisa ⋮ › Device Status › Queues. Si hay pagos o impresiones pendientes, NO reinicies — ve "Toast está sin internet".'],
            ['Make sure nobody is in the middle of a payment on it.', 'Asegúrate de que nadie esté cobrando en ella.'],
            ['Hold the power button until the menu shows, then tap Restart. Wait for Toast to open and sign back in with your own passcode.', 'Mantén presionado el botón de encendido hasta que salga el menú y toca Reiniciar. Espera a que abra Toast y entra con tu propio código.'],
        ],
    },
    {
        id: 'card-reader', cat: 'devices', source: 'starter',
        title: ['Card reader stopped responding', 'El lector de tarjetas dejó de responder'],
        keywords: ['card reader', 'reader', 'chip', 'tap', 'swipe', 'not reading', 'lector', 'no lee', 'no responde', 'tap to pay', 'apple pay', 'google pay', 'contactless', 'phone pay', 'wallet', 'tap'],
        steps: [
            ['Locate pending payments FIRST: ⋮ › Device Status › Queues (Credit Card Queue). Don\'t run the card again until you know what went through.', 'PRIMERO busca pagos pendientes: ⋮ › Device Status › Queues (Credit Card Queue). No vuelvas a pasar la tarjeta hasta saber qué pasó.'],
            ['Device Status › Status shows the card reader as Connected or not.', 'Device Status › Status muestra si el lector está Connected o no.'],
            ['Try another way: tap, then insert the chip, then swipe. Reseat the reader cable (or restart the handheld) only if no payments are pending.', 'Prueba otra forma: acercar, luego chip, luego deslizar. Vuelve a conectar el cable del lector (o reinicia la handheld) solo si no hay pagos pendientes.'],
        ],
        warn: ['Never write down or type a customer\'s card number by hand.', 'Nunca apuntes ni escribas a mano el número de tarjeta de un cliente.'],
    },

    // ── CASH DRAWER ─────────────────────────────────────────────────────
    {
        id: 'no-sale', cat: 'cash', source: 'starter', perm: '1.7 / 1.13',
        title: ['Open the cash drawer without a sale (No Sale)', 'Abrir la caja sin venta (No Sale)'],
        keywords: ['no sale', 'open drawer', 'make change', 'cash drawer', 'abrir caja', 'cambio', 'sin venta', 'give change', 'change for a bill', 'break a bill'],
        steps: [
            ['On the payment or check screen use No Sale (also in the cash drawer menu). Approve if asked.', 'En la pantalla de pago o de la cuenta usa No Sale (también en el menú de la caja). Aprueba si lo pide.'],
            ['Every No Sale is recorded with your name — only for making change.', 'Cada No Sale queda guardado con tu nombre — solo para dar cambio.'],
        ],
        warn: ['Opening the drawer does NOT record a refund. Cash refunds go through Refund (see "Refund a cash payment").', 'Abrir la caja NO registra un reembolso. Los reembolsos en efectivo se hacen con Refund (ve "Reembolsar un pago en efectivo").'],
    },
    {
        id: 'pay-out', cat: 'cash', source: 'starter',
        title: ['Pay out cash from the drawer (supplies / petty cash)', 'Sacar efectivo de la caja (compras / gastos)'],
        keywords: ['pay out', 'paid out', 'petty cash', 'take money out', 'supplies', 'sacar dinero', 'gastos', 'compras'],
        steps: [
            ['From the main menu open the cash drawer screen (Cash Drawer / Cash Management) and pick the drawer.', 'Desde el menú principal abre la pantalla de caja (Cash Drawer / Cash Management) y escoge la caja.'],
            ['Tap Pay Out (Cash Out), type the amount and a clear reason ("ice — store run").', 'Toca Pay Out (Cash Out), escribe la cantidad y un motivo claro ("hielo — compra en tienda").'],
            ['Approve, take the cash, and keep the store receipt with the drawer.', 'Aprueba, saca el efectivo y guarda el recibo de la tienda con la caja.'],
        ],
        warn: ['Never use a Pay Out for a guest refund.', 'Nunca uses Pay Out para un reembolso de cliente.'],
    },
    {
        id: 'close-drawer', cat: 'cash', source: 'starter',
        title: ['Count and close out the cash drawer', 'Contar y cerrar la caja'],
        keywords: ['close drawer', 'count drawer', 'end of day', 'close out day', 'cash count', 'over short', 'cerrar caja', 'contar caja', 'fin del dia', 'sobra falta'],
        steps: [
            ['Close every open check first (All checks › Open should be empty).', 'Primero cierra todas las cuentas abiertas (All checks › Open debe estar vacío).'],
            ['Count the drawer — the DD Mau app\'s Money Count tab adds it up for you.', 'Cuenta la caja — la pestaña Conteo de Dinero de la app de DD Mau lo suma por ti.'],
            ['In the cash drawer menu pick the drawer › Close Out / Count and enter the total counted. Manager Activities › Close Out Day finishes the business day if that\'s your job.', 'En el menú de caja escoge la caja › Close Out / Count y escribe el total contado. Manager Activities › Close Out Day cierra el día si te toca.'],
            ['If it\'s over/short by more than a few dollars, recount before saving and write a note.', 'Si sobra o falta más de unos dólares, vuelve a contar antes de guardar y escribe una nota.'],
        ],
    },

    // ── ACCESS, PASSCODES & TIME CLOCK ──────────────────────────────────
    {
        id: 'before-approve', cat: 'staff', source: 'manual', page: 1,
        title: ['Before you approve any change (manager checklist)', 'Antes de aprobar cualquier cambio (lista del gerente)'],
        keywords: ['approve', 'approval', 'manager approval', 'before', 'checklist', 'three dots', 'aprobar', 'aprobacion', 'lista', 'tres puntos'],
        steps: [
            ['Sign in with your OWN passcode. Confirm the location, check number, guest, total and payment status. Look for a previous correction before you tap again.', 'Entra con TU propio código. Confirma sucursal, número de cuenta, cliente, total y estado del pago. Revisa si ya hubo una corrección antes de volver a tocar.'],
            ['The three dots ON THE CHECK are for order actions. The device\'s top-right three dots are for Device Status. Tap the Toast logo or back arrow for the main menu.', 'Los tres puntos EN LA CUENTA son para acciones de la orden. Los tres puntos de arriba a la derecha son para Device Status. Toca el logo de Toast o la flecha para el menú principal.'],
            ['Button missing? Check the order source, payment status and your access, then ask the lead (see "Why is a button missing?"). Never share a passcode or bypass a restriction.', '¿Falta un botón? Revisa de dónde vino la orden, el pago y tu acceso, y pregúntale al encargado (ve "¿Por qué falta un botón?"). Nunca compartas un código ni te saltes una restricción.'],
        ],
    },
    {
        id: 'missing-button', cat: 'staff', source: 'manual', page: 21,
        title: ['Why is a button missing? (Toast permission numbers)', '¿Por qué falta un botón? (números de permiso de Toast)'],
        keywords: ['missing button', 'no button', 'cant find button', 'permission', 'access', 'greyed out', 'not allowed', 'falta boton', 'no aparece', 'permiso', 'acceso', 'cant', 'wont let me', 'not allowed', 'no me deja'],
        steps: [
            ['First check the location, order source, business date, payment status and whether the device is online.', 'Primero revisa la sucursal, de dónde vino la orden, la fecha, el pago y si el aparato tiene internet.'],
            ['Still missing? Give the lead the permission number below and the exact screen you\'re on.', '¿Sigue sin aparecer? Dale al encargado el número de permiso de abajo y la pantalla exacta donde estás.'],
            ['Orders & tickets: 1.1 / 1.2 Table Service or Quick Order (enter orders, reprint kitchen tickets) · 1.4 Payment Terminal · 1.5 Pending Orders (Orders Hub) · 1.8 / 1.9 view / edit other employees\' orders · 1.16 change table · 1.17 change server · 1.20 split checks.', 'Órdenes y tickets: 1.1 / 1.2 Table Service o Quick Order (órdenes, reimprimir tickets) · 1.4 Payment Terminal · 1.5 Pending Orders (Orders Hub) · 1.8 / 1.9 ver / editar órdenes de otros · 1.16 cambiar mesa · 1.17 cambiar empleado · 1.20 dividir cuentas.'],
            ['Food, prices & payments: 3.7 / 3.10 void items or orders, edit sent items · 3.25 open item · 3.8 / 3.23 void or refund payments, find checks · 3.1 discounts · 1.10 service charges · 3.28 tax exempt · 1.6 / 1.7 / 1.13 cash, drawer, No Sale · 3.11 other payment types · 1.15 offline cards.', 'Comida, precios y pagos: 3.7 / 3.10 anular platillos u órdenes, editar mandados · 3.25 artículo abierto · 3.8 / 3.23 anular o reembolsar pagos, buscar cuentas · 3.1 descuentos · 1.10 cargos de servicio · 3.28 exento de impuesto · 1.6 / 1.7 / 1.13 efectivo, caja, No Sale · 3.11 otras formas de pago · 1.15 tarjetas sin internet.'],
            ['During service: 3.29 throttle online orders (Snooze can also need 1.5, 6.4 and 6.6 — if blocked, call the authorized lead and leave access settings alone) · 5.2 Inventory & Quantity / 5.1 Full Quick Edit (86) · 5.7 / 5.8 / 5.9 Quick Edit price, add existing or new items.', 'Durante el servicio: 3.29 limitar órdenes en línea (Snooze también puede necesitar 1.5, 6.4 y 6.6 — si no deja, llama al encargado autorizado y no cambies los accesos) · 5.2 Inventario y cantidad / 5.1 Quick Edit completo (86) · 5.7 / 5.8 / 5.9 Quick Edit precio, agregar platillos.'],
        ],
        warn: ['A button being there doesn\'t set a spending limit. If prompted, an authorized manager enters THEIR OWN code privately. Never borrow a login.', 'Que aparezca un botón no significa que no haya límite. Si lo pide, un gerente autorizado pone SU PROPIO código en privado. Nunca uses el acceso de otro.'],
    },
    {
        id: 'switch-user', cat: 'staff', source: 'manual', page: 19,
        title: ['Manager approval, passcodes and Switch User', 'Aprobación de gerente, códigos y Switch User'],
        keywords: ['passcode', 'switch user', 'manager approval', 'swipe card', 'log out', 'login', 'codigo', 'cambiar usuario', 'aprobacion', 'forgot passcode', 'forgot code', 'no passcode', 'new passcode', 'olvide mi codigo'],
        steps: [
            ['When Toast asks for a manager, enter YOUR passcode or swipe your manager card privately — never share it or let staff use it.', 'Cuando Toast pida un gerente, pon TU código o pasa tu tarjeta de gerente en privado — nunca lo compartas ni dejes que el personal lo use.'],
            ['To change who is on the terminal, tap Switch User at the top — don\'t log the device out (logging out during an outage can lose queued payments).', 'Para cambiar quién usa la terminal, toca Switch User arriba — no cierres la sesión del aparato (cerrar sesión sin internet puede perder pagos en cola).'],
            ['Manager swipe card: Manager Activities › Register Swipe Card.', 'Tarjeta de gerente: Manager Activities › Register Swipe Card.'],
        ],
        tips: [['Forgot your passcode or a new hire has none? Passcodes are set in Toast Web — tell the owner.', '¿Olvidaste tu código o alguien nuevo no tiene? Los códigos se crean en Toast Web — avísale al dueño.']],
    },
    {
        id: 'forgot-clockout', cat: 'staff', source: 'starter',
        title: ['Someone forgot to clock in or out (fix a timecard)', 'Alguien olvidó marcar su entrada o salida (corregir horas)'],
        keywords: ['clock in', 'clock out', 'forgot', 'time clock', 'time cards', 'punch', 'hours', 'break', 'timecard', 'time card', 'fix timecard', 'edit timecard', 'employee', 'clock someone out', 'marcar entrada', 'marcar salida', 'olvido', 'horas'],
        steps: [
            ['Still here? Have them clock in/out now with their own passcode.', '¿Sigue aquí? Que marque ahora con su propio código.'],
            ['Already gone or wrong time? Manager Activities › Time Cards — fix the entry with the real time if your access allows.', '¿Ya se fue o la hora está mal? Manager Activities › Time Cards — corrige con la hora real si tu acceso lo permite.'],
            ['No access? Write down the name + real times and message the owner in the DD Mau chat the same day.', '¿No tienes acceso? Apunta el nombre y las horas reales y mándale mensaje al dueño en el chat de DD Mau el mismo día.'],
        ],
    },
];

// ── SEARCH ─────────────────────────────────────────────────────────────
// Plain-language questions ("how do i fix off line printers") → ranked
// articles. Local and instant; the page falls back to AI matching only when
// this finds next to nothing.

export function normalizeText(s) {
    return String(s || '')
        .toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/off\s*line/g, 'offline')
        .replace(/eighty[\s-]*six/g, '86')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

const STOP = new Set(('how do i a an the to my of on in for is are it can we you what when where why with from at this that ' +
    'and or be get got fix make need want wants help please do does there one some someone just customer guest ' +
    'como hago hacer un una el la los las de del para que se en es mi por con lo al y o no not').split(/\s+/));

// Words that mean the same thing to a manager. Each token maps to its group.
const SYNONYMS = [
    ['refund', 'return', 'refunds', 'reembolso', 'reembolsar', 'reembolsa', 'reembolse', 'devolver', 'devuelvo', 'devolucion', 'regresar', 'regreso', 'moneyback'],
    ['printer', 'printers', 'print', 'printing', 'impresora', 'impresoras', 'imprime', 'imprimo', 'imprimir', 'ticket', 'tickets'],
    ['offline', 'internet', 'wifi', 'network', 'connection', 'conexion', 'red', 'down'],
    ['void', 'delete', 'remove', 'cancel', 'anular', 'anulo', 'anula', 'anule', 'borrar', 'borro', 'quitar', 'quito', 'cancelar', 'cancelo', 'cancela'],
    ['86', 'stock', 'soldout', 'agotado', 'unavailable', 'outofstock'],
    ['discount', 'descuento', 'coupon', 'cupon', 'promo', 'off'],
    ['comp', 'free', 'cortesia', 'gratis', 'comped'],
    ['complaint', 'complain', 'queja', 'upset', 'angry', 'enojado', 'unhappy'],
    ['driver', 'drivers', 'repartidor', 'dasher', 'courier'],
    ['rush', 'busy', 'slammed', 'swamped', 'lleno', 'pico', 'snooze', 'pause', 'pausar'],
    ['allergy', 'allergic', 'allergies', 'alergia', 'alergico', 'anaphylaxis'],
    ['phone', 'call', 'caller', 'telefono', 'llamada'],
    ['bag', 'bags', 'bolsa', 'bolsas'],
    ['check', 'checks', 'cuenta', 'cuentas', 'bill', 'order', 'orders', 'orden', 'ordenes', 'pedido', 'account', 'tab'],
    ['closed', 'paid', 'cerrada', 'pagada', 'old', 'vieja'],
    ['drawer', 'caja', 'cash', 'efectivo', 'till', 'register'],
    ['tip', 'tips', 'propina', 'propinas', 'gratuity'],
    ['card', 'tarjeta', 'reader', 'lector', 'chip', 'swipe'],
    ['clock', 'punch', 'timecard', 'hours', 'horas', 'shift'],
    ['frozen', 'stuck', 'congelada', 'restart', 'reboot', 'reiniciar', 'froze', 'slow'],
    ['gift', 'regalo', 'giftcard'],
    ['split', 'dividir', 'separate', 'separar'],
    ['receipt', 'recibo', 'copy', 'copia'],
    ['amount', 'partial', 'cantidad', 'parcial', 'monto', 'dollars', 'dollar'],
    ['item', 'items', 'platillo', 'platillos', 'dish', 'thing'],
    ['add', 'agregar', 'extra', 'more', 'another', 'forgot'],
    ['paper', 'papel', 'roll', 'rollo', 'blank', 'jam'],
    ['online', 'doordash', 'uber', 'grubhub', 'pickup', 'linea'],
];
const SYN_OF = new Map();
SYNONYMS.forEach((g, i) => g.forEach(w => SYN_OF.set(w, i)));

function stem(t) {
    if (t.length > 4 && t.endsWith('ing')) return t.slice(0, -3);
    if (t.length > 3 && t.endsWith('es') && !t.endsWith('ses')) return t.slice(0, -2);
    if (t.length > 3 && t.endsWith('s')) return t.slice(0, -1);
    return t;
}
function groupOf(t) {
    if (SYN_OF.has(t)) return SYN_OF.get(t);
    const s = stem(t);
    return SYN_OF.has(s) ? SYN_OF.get(s) : null;
}

export function queryTokens(query) {
    const norm = normalizeText(query)
        .replace(/\bout of stock\b/g, 'outofstock').replace(/\bsold out\b/g, 'soldout')
        .replace(/\bmoney back\b/g, 'moneyback').replace(/\bgift card\b/g, 'giftcard');
    const toks = norm.split(' ').filter(t => t && !STOP.has(t));
    return [...new Set(toks)];
}

// Pre-built haystacks per article (both languages).
function fieldText(pairs) { return normalizeText((pairs || []).flat().join(' ')); }
const INDEX = MANUAL_ARTICLES.map(a => {
    const cat = MANUAL_CATEGORIES.find(c => c.id === a.cat);
    const title = normalizeText(a.title.join(' '));
    const keys = normalizeText(a.keywords.join(' '));
    const body = fieldText([...(a.steps || []), ...(a.tips || []), ...(a.warn ? [a.warn] : []),
        ...(a.path ? [a.path] : []), ...(a.say ? [a.say] : [])]);
    const catText = normalizeText(cat ? `${cat.en} ${cat.es}` : '');
    const words = (s) => new Set(s.split(' ').filter(Boolean));
    const groups = (s) => {
        const out = new Set();
        for (const w of s.split(' ')) { const g = groupOf(w); if (g !== null) out.add(g); }
        return out;
    };
    return {
        a,
        fields: [
            { w: 6, text: title, words: words(title), groups: groups(title) },
            { w: 4, text: keys, words: words(keys), groups: groups(keys) },
            { w: 2, text: catText, words: words(catText), groups: groups(catText) },
            { w: 1, text: body, words: words(body), groups: groups(body) },
        ],
    };
});

function tokenScore(tok, field) {
    if (field.words.has(tok)) return 1;
    const s = stem(tok);
    if (s !== tok && field.words.has(s)) return 1;
    const g = groupOf(tok);
    if (g !== null && field.groups.has(g)) return 0.8;
    if (tok.length >= 4) {
        for (const w of field.words) if (w.startsWith(tok) || (w.length >= 4 && tok.startsWith(w))) return 0.6;
    }
    return 0;
}

// Returns [{ article, score, matched }] best first. Empty query → [].
export function searchManual(query) {
    const toks = queryTokens(query);
    if (!toks.length) return [];
    const out = [];
    for (const entry of INDEX) {
        let score = 0, matched = 0;
        for (const tok of toks) {
            let best = 0;
            for (const f of entry.fields) best = Math.max(best, tokenScore(tok, f) * f.w);
            if (best > 0) matched++;
            score += best;
        }
        if (!matched) continue;
        // Reward articles that cover MORE of the question's words.
        score *= (matched / toks.length) ** 1.5;
        out.push({ article: entry.a, score, matched });
    }
    out.sort((x, y) => y.score - x.score);
    // Drop weak tail hits once there's a clearly better answer.
    const top = out[0]?.score || 0;
    return out.filter(r => r.score >= top * 0.25);
}

export function getArticle(id) { return MANUAL_ARTICLES.find(a => a.id === id) || null; }

// Common questions shown before searching.
export const QUICK_QUESTIONS = [
    ['Reprint a ticket', 'Reimprimir un ticket', 'reprint-kitchen'],
    ['Printer offline', 'Impresora fuera de línea', 'printer-offline'],
    ['Refund one item', 'Reembolsar un platillo', 'refund-item'],
    ['Refund an amount', 'Reembolsar una cantidad', 'refund-amount'],
    ['Paid, wants one more thing', 'Ya pagó y quiere algo más', 'add-item-paid'],
    ['Charged twice', 'Cobrado dos veces', 'charged-twice'],
    ['Too busy — pause online', 'Muy lleno — pausar en línea', 'rush-delay'],
    ['Where is the driver?', '¿Dónde está el repartidor?', 'where-driver'],
    ['86 an item', 'Poner en 86', 'eighty-six'],
    ['Internet down', 'Sin internet', 'offline-mode'],
];
