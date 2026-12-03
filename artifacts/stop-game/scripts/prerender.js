import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(__dirname, "..");
const distPath = path.join(packageRoot, "dist");
const indexPath = path.join(distPath, "index.html");
const SITE = "https://www.stopjuegodepalabras.com";

const escapeHtml = (value = "") => String(value)
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;")
  .replace(/'/g, "&#39;");

function setMeta(html, name, content, attribute = "name") {
  const tag = new RegExp(`<meta\s+${attribute}=["']${name}["'][^>]*>`, "i");
  const replacement = `<meta ${attribute}="${name}" content="${escapeHtml(content)}">`;
  return tag.test(html) ? html.replace(tag, replacement) : html.replace(/<\/head>/i, `  ${replacement}\n</head>`);
}

function makeDocument(shell, { route, canonicalRoute = route, title, description, body }) {
  const rootPattern = /<div\s+id=["']root["']\s*>[\s\S]*?<\/div>/i;
  if (!rootPattern.test(shell)) throw new Error("No se encontró #root en la plantilla de Vite.");
  let html = shell.replace(rootPattern, `<div id="root">${body}</div>`);
  html = html.replace(/<title>[^<]*<\/title>/i, `<title>${escapeHtml(title)}</title>`);
  html = setMeta(html, "description", description);
  html = setMeta(html, "og:title", title, "property");
  html = setMeta(html, "og:description", description, "property");
  html = setMeta(html, "og:url", `${SITE}${canonicalRoute || "/"}`, "property");
  const canonical = `<link rel="canonical" href="${SITE}${canonicalRoute || "/"}">`;
  if (/<link\s+rel=["']canonical["']/i.test(html)) {
    html = html.replace(/<link\s+rel=["']canonical["'][^>]*>/i, canonical);
  } else {
    html = html.replace(/<\/head>/i, `  ${canonical}\n</head>`);
  }
  return html;
}

function pageBody(title, intro, sections = []) {
  return `<main data-prerendered="true" class="seo-content"><article><h1>${escapeHtml(title)}</h1><p>${intro}</p>${sections.map(([heading, text]) => `<section><h2>${escapeHtml(heading)}</h2><p>${text}</p></section>`).join("")}</article><nav aria-label="Más información"><a href="/">Jugar a STOP</a> · <a href="/como-jugar">Cómo jugar</a> · <a href="/blog">Blog</a> · <a href="/faq">Preguntas frecuentes</a></nav></main>`;
}

if (!fs.existsSync(indexPath)) {
  throw new Error(`No se encontró el index.html real de Vite en: ${indexPath}`);
}

const shell = fs.readFileSync(indexPath, "utf8");
if (!/<div\s+id=["']root["']\s*>/i.test(shell)) {
  throw new Error('dist/index.html no contiene el contenedor React <div id="root"></div> esperado.');
}

const homepage = {
  route: "",
  title: "STOP - Juego de palabras online: juega gratis",
  description: "Juega a STOP online gratis. Completa categorías con palabras que empiecen por la letra indicada, compite contra amigos o la IA y descubre nuevas formas de jugar.",
  body: `
      <main data-prerendered="true">
        <h1>STOP: juego de palabras online</h1>
        <p>STOP es un juego de palabras rápido y divertido en el que tienes que encontrar respuestas que empiecen por una letra determinada y encajen en distintas categorías. La idea es sencilla, pero cada ronda pone a prueba tu vocabulario, tu capacidad para pensar bajo presión y tu creatividad. Puedes jugar desde el móvil o el ordenador y disfrutar de una partida cuando quieras, tanto para practicar a solas como para compartirla con otras personas.</p>
        <p>En cada partida aparece una letra y varias categorías. Tu objetivo es escribir una respuesta válida para cada una antes de que termine el tiempo. Cuando terminas puedes pulsar STOP, se cierra la ronda y llega el momento de revisar las respuestas. Al revelar la ronda puedes compararlas por categoría y consultar la puntuación que muestra la modalidad elegida.</p>
        <h2>¿Qué es STOP?</h2>
        <p>STOP, conocido también en muchos lugares como Basta o Tutti Frutti, pertenece a la familia de juegos de palabras que se pueden jugar con una hoja de papel y un lápiz. Esta versión online conserva esa mecánica y la adapta a una experiencia digital. Las partidas pueden incluir categorías como nombres, animales, países, alimentos, profesiones o colores, y la combinación hace que cada letra plantee un reto diferente.</p>
        <p>La gracia del juego está en la variedad. Una letra puede parecer fácil hasta que aparece una categoría complicada; otra puede obligarte a recordar una palabra que hacía años que no utilizabas. Por eso una partida de STOP sirve tanto para competir como para practicar vocabulario y descubrir palabras nuevas.</p>
        <h2>¿Cómo se juega?</h2>
        <ol>
          <li>Entra en una partida y revisa las categorías de la ronda.</li>
          <li>Cuando aparece la letra, busca una palabra que empiece por ella para cada categoría.</li>
          <li>Escribe tus respuestas mientras el contador está activo.</li>
          <li>Pulsa STOP cuando hayas terminado o espera a que finalice el tiempo.</li>
          <li>Compara las respuestas y consulta la puntuación de la ronda.</li>
        </ol>
        <p>Si quieres conocer las reglas con más detalle, consulta nuestra <a href="/como-jugar">guía sobre cómo jugar a STOP</a>. Allí explicamos la dinámica, las categorías, la puntuación y distintas estrategias para mejorar.</p>
        <h2>Juega solo o con otras personas</h2>
        <p>Puedes utilizar STOP como una forma de practicar por tu cuenta o entrar en partidas multijugador. Jugar contra la IA permite entrenar la rapidez mental y ampliar tu repertorio de respuestas sin depender de que haya otra persona disponible. En las partidas online puedes competir con amigos y otros jugadores, comparar resultados y tratar de mejorar tu posición en el ranking.</p>
        <p>La experiencia está pensada para que una partida sea fácil de empezar y también para que haya motivos para volver. Las diferentes categorías y modos hacen que no tengas que repetir siempre la misma combinación de respuestas. STOP también incorpora sistemas propios de partidas online, como ranking, retos diarios, progresión y partidas multijugador.</p>
        <h2>Cómo funciona la versión online de STOP</h2>
        <p>La versión online mantiene la mecánica del juego de categorías y añade sistemas digitales para gestionar rondas, respuestas y resultados. Puedes practicar contra la IA, crear o unirte a partidas multijugador y consultar tu progreso después de jugar. La plataforma separa la experiencia de juego de las páginas informativas para que puedas conocer las reglas, estrategias y características del servicio antes de empezar.</p>
        <p>Si quieres conocer estos sistemas con más detalle, consulta nuestra <a href="/como-funciona">guía sobre cómo funciona STOP El Juego</a>.</p>
        <h2>¿Por qué es divertido?</h2>
        <p>STOP mezcla tres cosas que funcionan especialmente bien juntas: palabras, tiempo y competición. El límite de tiempo hace que tengas que tomar decisiones rápidas; las categorías te obligan a cambiar de una idea a otra; y la puntuación convierte cada respuesta en una pequeña apuesta entre velocidad y originalidad. Además, las respuestas inesperadas suelen ser parte de lo más divertido de una partida: una palabra que alguien recuerda de repente puede cambiar el resultado de una ronda.</p>
        <p>También es un juego fácil de explicar. No necesitas aprender un sistema complicado antes de empezar: basta con entender las categorías y la regla de la letra inicial. Después, la práctica hace que cada vez encuentres respuestas con mayor rapidez.</p>
        <h2>Consejos para mejorar en STOP</h2>
        <p>Una buena estrategia es familiarizarte con las categorías antes de que empiece el contador. También ayuda a practicar con letras menos habituales y a ampliar el vocabulario por temas. No te quedes demasiado tiempo bloqueado en una sola categoría: una respuesta sencilla en varias categorías puede ser más útil que intentar encontrar una palabra perfecta y dejar otras casillas vacías.</p>
        <p>Con la práctica aprenderás a reconocer rápidamente familias de palabras, nombres, lugares y conceptos que pueden encajar en distintas categorías. Si quieres más ideas, puedes visitar nuestras <a href="/estrategias">guías y recursos</a> y consultar el <a href="/blog">blog de STOP</a>, donde publicamos contenidos sobre estrategias, vocabulario y novedades del juego.</p>
        <h2>Empieza una partida</h2>
        <p>Si te gustan los juegos de palabras, STOP está pensado para que puedas empezar una partida sin complicaciones. Elige cómo quieres jugar, prepara tus categorías y demuestra cuántas respuestas puedes encontrar antes de que termine el tiempo. Puedes volver a jugar para intentar mejorar tu puntuación, practicar una letra difícil o simplemente pasar un rato entretenido.</p>
        <p><a href="/como-jugar">Aprende las reglas de STOP</a>, descubre nuestras <a href="/blog">publicaciones del blog</a> y explora las <a href="/estrategias">guías del juego</a> antes de empezar. Cuando estés listo, vuelve a esta página y juega a STOP online.</p>
      </main>
    `,
};

const staticPages = [
  {
    route: "/como-jugar",
    title: "Cómo jugar a STOP El Juego: reglas básicas",
    description: "Aprende a elegir una modalidad, completar categorías con la letra de la ronda y consultar el resultado de STOP El Juego.",
    body: pageBody("Cómo jugar a STOP El Juego", "Reglas básicas para empezar una partida y comprender cómo se desarrolla una ronda.", [
      ["1. Elige una modalidad", "En la pantalla de inicio, selecciona una de las modalidades disponibles. Puedes jugar en solitario contra la inteligencia artificial o entrar en una partida multijugador, por ejemplo creando una sala y compartiendo su código con otras personas."],
      ["2. Lee la letra y las categorías", "Al comenzar la ronda se muestra una letra y aparecen las categorías que debes completar. Las categorías pueden cambiar según la modalidad o la configuración de la partida."],
      ["3. Escribe tus respuestas", "Escribe una palabra o expresión que empiece por la letra indicada y que corresponda a cada categoría. Si no encuentras una respuesta, puedes dejar esa casilla sin completar y continuar con las demás."],
      ["4. Termina la ronda", "El tiempo disponible depende de la modalidad. Cuando hayas terminado, utiliza el control STOP si está disponible; si no, la ronda se cerrará al agotarse el contador. Sigue las indicaciones que aparezcan en pantalla."],
      ["5. Revisa el resultado", "Al cerrar la ronda podrás consultar las respuestas y el resultado. Para que una respuesta sea válida debe comenzar por la letra de la ronda y encajar en la categoría. Al revelar la ronda puedes comparar las respuestas de cada categoría y consultar la valoración que muestra la modalidad."],
      ["Consejos para jugar", "Empieza por las categorías para las que encuentres una respuesta con facilidad. Si te bloqueas, pasa a otra categoría y vuelve después si queda tiempo. Comprueba la letra y la categoría, y revisa las instrucciones específicas del modo elegido."]
    ]),
  },
  {
    route: "/como-funciona",
    title: "Cómo funciona STOP El Juego: rondas, respuestas y modos",
    description: "Descubre cómo se prepara una ronda, cómo se responden las categorías y qué cambia entre las modalidades de STOP El Juego.",
    body: pageBody("Cómo funciona STOP El Juego", "STOP combina una letra, varias categorías y un tiempo limitado. Esta guía explica el recorrido de una partida y qué debes revisar en cada fase.", [
      ["1. Elige una modalidad", "Selecciona una modalidad individual o multijugador entre las opciones disponibles. Cada modo puede tener sus propias condiciones, categorías y duración."],
      ["2. Prepara la ronda", "Antes de escribir, revisa las categorías que aparecen en pantalla y las instrucciones específicas de la partida. No des por hecho que todas las rondas utilizan la misma combinación."],
      ["3. Completa las categorías", "Cuando aparece la letra, escribe en cada casilla una palabra que empiece por ella y que responda a la categoría. Una respuesta debe cumplir ambas condiciones."],
      ["4. Duración de las rondas", "Como referencia habitual, el modo individual normal dura 60 segundos y el modo rápido, 30. En multijugador, Clásico suele utilizar 60 segundos y Blitz, 30. Los eventos especiales y algunos ajustes pueden modificar la duración: el contador visible en la partida es siempre la referencia."],
      ["5. Cierra y compara", "Pulsa STOP cuando el modo lo permita o espera al final del contador. Al revelar la ronda puedes comparar las respuestas de cada categoría y consultar la valoración que muestra la modalidad."],
      ["Puntuación individual", "En el modo individual frente a la IA, una respuesta válida distinta de la respuesta de la IA en esa categoría suma 10 puntos; si coincide, suma 5. Una respuesta vacía o no válida suma 0."],
      ["Bonus de STOP en multijugador", "En una sala multijugador, quien pulsa STOP recibe 5 puntos adicionales si completa todas las categorías configuradas con respuestas válidas."],
      ["Penalización de Espía", "En el modo individual, cada uso de Espía resta 10 puntos. En multijugador, Espía resta 10 puntos por ronda aunque se realicen dos consultas. El límite de usos depende de la modalidad y de la cuenta."],
      ["Individual y multijugador", "El modo individual permite practicar sin esperar a otras personas. En multijugador puedes crear una sala y compartir el código para que otras personas se unan."],
      ["Aprende de cada resultado", "Revisa las respuestas que no conocías, comprueba por qué una palabra encaja o no en una categoría y utiliza las guías del blog para practicar letras y temas concretos."]
    ]),
  },
  {
    route: "/acerca",
    title: "Acerca de STOP El Juego",
    description: "Conoce el proyecto independiente STOP El Juego, sus modalidades, sus contenidos y las vías de contacto.",
    body: pageBody("Acerca de STOP El Juego", "STOP El Juego es un proyecto independiente inspirado en los juegos de categorías y palabras. La propuesta consiste en encontrar respuestas que empiecen por una letra y encajen en distintas categorías, dentro del tiempo de cada ronda.", [
      ["Qué puedes encontrar", "La plataforma ofrece partidas individuales contra la inteligencia artificial y opciones de juego multijugador. La modalidad, las categorías y las condiciones de cada ronda se muestran antes o durante la partida, por lo que pueden variar según el modo elegido. También publicamos guías y artículos sobre reglas, vocabulario y estrategias para ayudar a conocer mejor el juego y practicar con distintas letras."],
      ["Desarrollo del proyecto", "STOP El Juego se mantiene como un proyecto independiente. Trabajamos en corregir problemas y mejorar la claridad de las instrucciones, la estabilidad de las partidas y la experiencia de uso desde móviles y ordenadores."],
      ["Contacto", "Para enviar sugerencias, hacer una consulta o comunicar una incidencia, puedes escribir a <a href=\"mailto:dorynex@stopjuegodepalabras.com\">dorynex@stopjuegodepalabras.com</a> o utilizar el <a href=\"/contacto\">formulario de contacto</a>."],
      ["Independencia", "STOP El Juego es un proyecto independiente y no está afiliado a los titulares de las marcas de terceros que puedan mencionarse en sus contenidos."]
    ]),
  },
  {
    route: "/faq",
    title: "Preguntas frecuentes sobre STOP El Juego",
    description: "Respuestas prácticas sobre rondas, modalidades, respuestas válidas, cuentas, dispositivos y soporte de STOP El Juego.",
    body: pageBody("Preguntas frecuentes sobre STOP El Juego", "Información práctica para empezar una partida y resolver las dudas habituales sobre el funcionamiento de STOP.", [
      ["¿Qué es STOP El Juego?", "Es un juego de palabras por categorías. En cada ronda recibes una letra y debes escribir respuestas que empiecen por ella y encajen en las categorías mostradas."],
      ["¿Cómo empiezo una partida?", "Abre el juego, elige una modalidad disponible y sigue las indicaciones de la pantalla. Comprueba la letra y las categorías antes de empezar a escribir."],
      ["¿Cuánto dura una ronda?", "El tiempo depende de la modalidad y de la configuración de la partida. El contador visible durante la ronda es la referencia válida."],
      ["¿Qué ocurre cuando pulso STOP?", "En los modos que permiten detener la ronda, el control STOP cierra el tiempo de respuesta. Si nadie la termina antes, la ronda se cierra cuando llega a cero."],
      ["¿Qué hace que una respuesta sea válida?", "Debe empezar por la letra de la ronda y corresponder a la categoría solicitada. Consulta las instrucciones de la partida cuando tengas dudas."],
      ["¿Qué pasa si otro jugador escribe la misma respuesta?", "Al revelar la ronda, las respuestas coincidentes se marcan como repetidas."],
      ["¿Puedo jugar sin otras personas?", "Sí. El modo individual permite jugar por tu cuenta contra la inteligencia artificial."],
      ["¿Cómo invito a mis amigos?", "Entra en el modo multijugador, crea una sala y comparte el código que aparece para que otras personas puedan unirse."],
      ["¿Necesito conexión a Internet?", "Sí. STOP es un juego online y necesita conexión para cargar la plataforma y utilizar las funciones de partida."],
      ["¿Tengo que crear una cuenta?", "Puedes acceder como invitado cuando esa opción esté disponible. Iniciar sesión permite utilizar funciones vinculadas a tu cuenta."],
      ["¿Puedo jugar desde un móvil?", "Sí. Puedes abrir STOP desde el navegador de un móvil, una tablet o un ordenador."],
      ["¿Dónde encuentro ayuda?", "Consulta las guías del blog o escribe a dorynex@stopjuegodepalabras.com. También puedes utilizar el formulario de contacto."]
    ]),
  },
  {
    route: "/contacto",
    title: "Contacto y soporte de STOP El Juego",
    description: "Contacta con el equipo de STOP El Juego para comunicar incidencias, enviar sugerencias o solicitar ayuda.",
    body: pageBody("Contacto y soporte", "Si tienes problemas al acceder, iniciar una partida o utilizar una función, puedes ponerte en contacto con el equipo de STOP El Juego.", [
      ["Soporte por correo", "Escribe a dorynex@stopjuegodepalabras.com e indica qué estabas intentando hacer y el dispositivo y navegador que utilizas. No incluyas contraseñas ni datos de pago."],
      ["Sugerencias", "También puedes enviar ideas para mejorar las categorías, las reglas, la accesibilidad o la experiencia multijugador."]
    ]),
  },
  {
    route: "/eliminar-cuenta",
    title: "Eliminar cuenta y datos de STOP El Juego",
    description: "Información para solicitar la eliminación de tu cuenta y los datos asociados a STOP El Juego.",
    body: pageBody("Eliminar cuenta y datos", "Puedes solicitar la eliminación de tu cuenta y de los datos asociados mediante el formulario de esta página o por correo electrónico. El formulario solo prepara el mensaje; debes enviarlo para que recibamos la solicitud.", [
      ["Cómo enviar la solicitud", "Indica el correo electrónico o nombre de usuario asociado a tu cuenta. El formulario prepara un mensaje en tu aplicación de correo, pero no lo envía automáticamente. La solicitud se revisará y podremos pedirte información para verificar que eres el titular."],
      ["Si no se abre tu aplicación de correo", "Envía manualmente un mensaje a dorynex@stopjuegodepalabras.com con el asunto «Eliminar mi cuenta» e indica el email o nombre de usuario de STOP. No incluyas contraseñas ni datos de pago."],
      ["Suscripciones", "Eliminar tu cuenta no cancela por sí solo una suscripción de Google Play ni confirma la cancelación de Premium web mediante Stripe. Gestiona Google Play desde https://play.google.com/store/account/subscriptions. Si pagas mediante Stripe, indica la suscripción en tu solicitud y espera la confirmación del equipo antes de darla por cancelada. No envíes datos de tarjeta."]
    ]),
  },
  {
    route: "/delete-account",
    canonicalRoute: "/eliminar-cuenta",
    title: "Eliminar cuenta y datos de STOP El Juego",
    description: "Información para solicitar la eliminación de tu cuenta y los datos asociados a STOP El Juego.",
    body: pageBody("Eliminar cuenta y datos", "Puedes solicitar la eliminación de tu cuenta y de los datos asociados mediante el formulario de esta página o por correo electrónico. El formulario solo prepara el mensaje; debes enviarlo para que recibamos la solicitud.", [
      ["Cómo enviar la solicitud", "Indica el correo electrónico o nombre de usuario asociado a tu cuenta. El formulario prepara un mensaje en tu aplicación de correo, pero no lo envía automáticamente. La solicitud se revisará y podremos pedirte información para verificar que eres el titular."],
      ["Si no se abre tu aplicación de correo", "Envía manualmente un mensaje a dorynex@stopjuegodepalabras.com con el asunto «Eliminar mi cuenta» e indica el email o nombre de usuario de STOP. No incluyas contraseñas ni datos de pago."],
      ["Suscripciones", "Eliminar tu cuenta no cancela por sí solo una suscripción de Google Play ni confirma la cancelación de Premium web mediante Stripe. Gestiona Google Play desde https://play.google.com/store/account/subscriptions. Si pagas mediante Stripe, indica la suscripción en tu solicitud y espera la confirmación del equipo antes de darla por cancelada. No envíes datos de tarjeta."]
    ]),
  },
  {
    route: "/privacidad",
    title: "Política de privacidad de STOP El Juego",
    description: "Consulta qué datos trata STOP El Juego, cómo utiliza cookies y tecnologías publicitarias y cómo ejercer tus derechos.",
    body: pageBody("Política de privacidad", "Última actualización: 18 de noviembre de 2026. En STOP valoramos tu privacidad. Esta política explica qué información tratamos, para qué la usamos y con qué servicios puede compartirse.", [
      ["1. Información que recopilamos", "Podemos tratar tu nombre de usuario, correo electrónico cuando el proveedor de inicio de sesión lo facilita, foto de perfil, datos de partidas, puntuaciones, progreso, preferencias y datos necesarios para mantener tu sesión y tu cuenta. También registramos eventos de uso del juego para medir funcionamiento y actividad. Estos eventos pueden incluir un identificador de jugador, identificador de sesión, idioma, plataforma, modo de juego y datos técnicos o de contexto asociados al evento."],
      ["2. Uso de la información", "Usamos la información para gestionar tu cuenta, sesión, perfil, partidas, ranking y progreso; procesar pagos y suscripciones a través de Stripe o Google Play; enviar notificaciones si las activas; medir y mejorar el funcionamiento, la seguridad y la experiencia del juego; y mostrar publicidad cuando corresponda al servicio que estés utilizando."],
      ["3. Analítica, publicidad y cookies", "La versión web utiliza Google Analytics y Google Tag Manager para analítica y puede cargar Google AdSense para publicidad. La aplicación Android/TWA puede utilizar servicios de publicidad y medición asociados a Google Play y AdMob. Estos servicios y sus proveedores pueden utilizar cookies, identificadores, direcciones IP, balizas web u otras tecnologías para medir el uso del servicio, limitar la frecuencia de los anuncios, detectar actividad no válida y, cuando exista el consentimiento requerido, personalizar la publicidad. Cuando se muestran anuncios de Google, Google y sus partners pueden utilizar cookies para mostrar anuncios basados en visitas anteriores de este sitio o de otros sitios. También pueden leer o almacenar cookies en el navegador y tratar identificadores u otros datos técnicos relacionados con la publicidad. Otros proveedores o redes publicitarias que participen en la publicación de anuncios pueden utilizar tecnologías similares; sus tratamientos se rigen por sus propias políticas. Puedes consultar <a href=\"https://policies.google.com/technologies/partner-sites\" target=\"_blank\" rel=\"noopener noreferrer\">cómo utiliza Google los datos</a>, gestionar la personalización desde <a href=\"https://adssettings.google.com/\" target=\"_blank\" rel=\"noopener noreferrer\">Configuración de anuncios de Google</a> y consultar opciones de exclusión en <a href=\"https://www.aboutads.info/choices/\" target=\"_blank\" rel=\"noopener noreferrer\">YourAdChoices</a>. El uso de cookies y tecnologías no esenciales y el tratamiento de datos para publicidad se gestionan de acuerdo con las opciones de consentimiento que correspondan a tu región y a la configuración de los servicios publicitarios. Puedes consultar o modificar las opciones de privacidad que se te presenten en el mensaje de consentimiento del sitio."],
      ["4. Terceros", "Podemos utilizar servicios de Google para autenticación, analítica, publicidad, notificaciones y distribución en Google Play, y Stripe para pagos. Estos proveedores procesan los datos de acuerdo con sus propias condiciones y políticas de privacidad. No vendemos tus datos personales."],
      ["5. Tus derechos y eliminación de cuenta", "Puedes solicitar el acceso, rectificación o eliminación de tus datos escribiendo a <a href=\"mailto:dorynex@stopjuegodepalabras.com\">dorynex@stopjuegodepalabras.com</a>. También puedes consultar la página de <a href=\"/eliminar-cuenta\">eliminación de cuenta</a> para enviar una solicitud específica."],
      ["6. Contacto para cuestiones de privacidad", "Para cualquier consulta sobre esta política o sobre el tratamiento de datos personales, puedes contactar con el responsable del proyecto STOP en <a href=\"mailto:dorynex@stopjuegodepalabras.com\">dorynex@stopjuegodepalabras.com</a>. También puedes escribirnos a través de <a href=\"/contacto\">nuestra página de contacto</a>."]
    ]),
  },
  {
    route: "/privacy",
    canonicalRoute: "/privacidad",
    title: "Política de privacidad de STOP El Juego",
    description: "Consulta qué datos trata STOP El Juego, cómo utiliza cookies y tecnologías publicitarias y cómo ejercer tus derechos.",
    body: pageBody("Política de privacidad", "Última actualización: 18 de noviembre de 2026. En STOP valoramos tu privacidad. Esta política explica qué información tratamos, para qué la usamos y con qué servicios puede compartirse.", [
      ["1. Información que recopilamos", "Podemos tratar tu nombre de usuario, correo electrónico cuando el proveedor de inicio de sesión lo facilita, foto de perfil, datos de partidas, puntuaciones, progreso, preferencias y datos necesarios para mantener tu sesión y tu cuenta. También registramos eventos de uso del juego para medir funcionamiento y actividad. Estos eventos pueden incluir un identificador de jugador, identificador de sesión, idioma, plataforma, modo de juego y datos técnicos o de contexto asociados al evento."],
      ["2. Uso de la información", "Usamos la información para gestionar tu cuenta, sesión, perfil, partidas, ranking y progreso; procesar pagos y suscripciones a través de Stripe o Google Play; enviar notificaciones si las activas; medir y mejorar el funcionamiento, la seguridad y la experiencia del juego; y mostrar publicidad cuando corresponda al servicio que estés utilizando."],
      ["3. Analítica, publicidad y cookies", "La versión web utiliza Google Analytics y Google Tag Manager para analítica y puede cargar Google AdSense para publicidad. La aplicación Android/TWA puede utilizar servicios de publicidad y medición asociados a Google Play y AdMob. Estos servicios y sus proveedores pueden utilizar cookies, identificadores, direcciones IP, balizas web u otras tecnologías para medir el uso del servicio, limitar la frecuencia de los anuncios, detectar actividad no válida y, cuando exista el consentimiento requerido, personalizar la publicidad. Cuando se muestran anuncios de Google, Google y sus partners pueden utilizar cookies para mostrar anuncios basados en visitas anteriores de este sitio o de otros sitios. También pueden leer o almacenar cookies en el navegador y tratar identificadores u otros datos técnicos relacionados con la publicidad. Otros proveedores o redes publicitarias que participen en la publicación de anuncios pueden utilizar tecnologías similares; sus tratamientos se rigen por sus propias políticas. Puedes consultar <a href=\"https://policies.google.com/technologies/partner-sites\" target=\"_blank\" rel=\"noopener noreferrer\">cómo utiliza Google los datos</a>, gestionar la personalización desde <a href=\"https://adssettings.google.com/\" target=\"_blank\" rel=\"noopener noreferrer\">Configuración de anuncios de Google</a> y consultar opciones de exclusión en <a href=\"https://www.aboutads.info/choices/\" target=\"_blank\" rel=\"noopener noreferrer\">YourAdChoices</a>. El uso de cookies y tecnologías no esenciales y el tratamiento de datos para publicidad se gestionan de acuerdo con las opciones de consentimiento que correspondan a tu región y a la configuración de los servicios publicitarios. Puedes consultar o modificar las opciones de privacidad que se te presenten en el mensaje de consentimiento del sitio."],
      ["4. Terceros", "Podemos utilizar servicios de Google para autenticación, analítica, publicidad, notificaciones y distribución en Google Play, y Stripe para pagos. Estos proveedores procesan los datos de acuerdo con sus propias condiciones y políticas de privacidad. No vendemos tus datos personales."],
      ["5. Tus derechos y eliminación de cuenta", "Puedes solicitar el acceso, rectificación o eliminación de tus datos escribiendo a <a href=\"mailto:dorynex@stopjuegodepalabras.com\">dorynex@stopjuegodepalabras.com</a>. También puedes consultar la página de <a href=\"/eliminar-cuenta\">eliminación de cuenta</a> para enviar una solicitud específica."],
      ["6. Contacto para cuestiones de privacidad", "Para cualquier consulta sobre esta política o sobre el tratamiento de datos personales, puedes contactar con el responsable del proyecto STOP en <a href=\"mailto:dorynex@stopjuegodepalabras.com\">dorynex@stopjuegodepalabras.com</a>. También puedes escribirnos a través de <a href=\"/contacto\">nuestra página de contacto</a>."]
    ]),
  },
  {
    route: "/terminos",
    title: "Términos y condiciones de STOP El Juego",
    description: "Lee las condiciones de uso de STOP El Juego, las reglas sobre cuentas, compras, conducta y propiedad intelectual.",
    body: pageBody("Términos y condiciones", "Última actualización: 17 de junio de 2026. Al utilizar STOP aceptas estas condiciones. Si no estás de acuerdo con ellas, no utilices el servicio.", [
      ["Uso del servicio", "STOP es un juego de palabras gratuito para mayores de 13 años. Puedes jugar sin registro, aunque algunas funciones como el ranking o la tienda pueden requerir una cuenta."],
      ["Cuentas", "Eres responsable de la actividad realizada desde tu cuenta y de mantener protegidas tus credenciales. No compartas tu contraseña con terceros."],
      ["Compras", "Los packs opcionales y sus condiciones se muestran antes de completar la compra. Consulta la información del producto y las condiciones del proveedor de pago antes de confirmar."],
      ["Conducta", "No está permitido hacer trampas, acosar a otros jugadores ni utilizar lenguaje ofensivo. El incumplimiento puede dar lugar a medidas sobre la cuenta."],
      ["Propiedad intelectual", "Los elementos propios de STOP pertenecen a sus titulares. Las marcas de terceros mencionadas en el servicio pertenecen a sus respectivos propietarios."],
      ["Cambios y contacto", "Las condiciones pueden actualizarse. Para consultas, visita la página de contacto o escribe a dorynex@stopjuegodepalabras.com."]
    ]),
  },
  {
    route: "/terms",
    canonicalRoute: "/terminos",
    title: "Términos y condiciones de STOP El Juego",
    description: "Lee las condiciones de uso de STOP El Juego, las reglas sobre cuentas, compras, conducta y propiedad intelectual.",
    body: pageBody("Términos y condiciones", "Última actualización: 17 de junio de 2026. Al utilizar STOP aceptas estas condiciones. Si no estás de acuerdo con ellas, no utilices el servicio.", [
      ["Uso del servicio", "STOP es un juego de palabras gratuito para mayores de 13 años. Puedes jugar sin registro, aunque algunas funciones como el ranking o la tienda pueden requerir una cuenta."],
      ["Conducta", "No está permitido hacer trampas, acosar a otros jugadores ni utilizar lenguaje ofensivo. El incumplimiento puede dar lugar a medidas sobre la cuenta."],
      ["Contacto", "Para consultas, visita la página de contacto o escribe a dorynex@stopjuegodepalabras.com."]
    ]),
  },
  {
    route: "/estrategias",
    title: "Estrategias y vocabulario para jugar mejor a STOP",
    description: "Consejos para pensar palabras por letra, elegir categorías y mejorar tus respuestas en el juego STOP.",
    body: pageBody("Estrategias para jugar mejor a STOP", "Una buena estrategia consiste en combinar vocabulario preparado con decisiones rápidas durante cada ronda. No se trata solo de escribir deprisa: las respuestas deben encajar con la letra y la categoría.", [
      ["Prepara familias de palabras", "Practica vocabulario por temas: animales, ciudades, alimentos, profesiones, objetos y nombres. Aprender grupos de palabras facilita recuperar una respuesta bajo presión."],
      ["Entrena las letras difíciles", "Dedica partidas de práctica a letras menos frecuentes. Anota respuestas válidas que te cueste recordar y revisa después si realmente encajan en la categoría."],
      ["Gestiona el tiempo", "Responde primero las categorías que dominas. Si una palabra no aparece, pasa a otra casilla y vuelve al final si queda tiempo."],
      ["Busca originalidad sin inventar", "Una respuesta poco común puede diferenciarte, pero debe existir y ser válida. Si el grupo utiliza reglas especiales, acordadlas antes de comenzar."]
    ]),
  },
];

const vite = await createServer({
  root: packageRoot,
  mode: "production",
  configFile: path.join(packageRoot, "vite.config.ts"),
  server: { middlewareMode: true },
  appType: "custom",
});
let allPosts;
try {
  const blogModule = await vite.ssrLoadModule("/src/data/blog/index.ts");
  allPosts = blogModule.ALL_POSTS;
} finally {
  await vite.close();
}

if (!Array.isArray(allPosts) || allPosts.length === 0) {
  throw new Error("No se pudieron cargar los artículos del blog para el prerenderizado.");
}

const pages = [homepage, ...staticPages];
for (const post of allPosts) {
  const markdownHtml = renderToStaticMarkup(
    React.createElement(ReactMarkdown, { remarkPlugins: [remarkGfm] }, post.content),
  );
  const updatedLabel = post.updatedAt && post.updatedAt !== post.publishedAt
    ? ` · Actualizado: <time datetime="${escapeHtml(post.updatedAt)}">${escapeHtml(post.updatedAt)}</time>`
    : "";
  const article = `<main data-prerendered="true" class="seo-content"><article><nav aria-label="Migas de pan"><a href="/">Inicio</a> / <a href="/blog">Blog</a></nav><header><h1>${escapeHtml(post.title)}</h1><p>${escapeHtml(post.description)}</p><p>Publicado: <time datetime="${escapeHtml(post.publishedAt)}">${escapeHtml(post.publishedAt)}</time>${updatedLabel} · ${escapeHtml(post.readMinutes)} min de lectura · ${escapeHtml(post.author)}</p></header><div class="blog-content">${markdownHtml}</div><p><a href="/blog">Volver al blog</a> · <a href="/">Jugar a STOP</a></p></article></main>`;
  pages.push({
    route: `/blog/${post.slug}`,
    title: `${post.title} | Blog STOP`,
    description: post.description,
    body: article,
  });
}

const blogCards = allPosts.map((post) => `<article><h2><a href="/blog/${encodeURIComponent(post.slug)}">${escapeHtml(post.title)}</a></h2><p>${escapeHtml(post.description)}</p><p>${escapeHtml(post.category)} · ${escapeHtml(post.readMinutes)} min de lectura</p></article>`).join("");
pages.push({
  route: "/blog",
  title: "Blog STOP: estrategias, vocabulario y guías",
  description: "Artículos y guías para aprender las reglas de STOP, practicar vocabulario por letra y mejorar tus estrategias de juego.",
  body: `<main data-prerendered="true" class="seo-content"><h1>Blog de STOP</h1><p>Guías prácticas, vocabulario y estrategias para jugar al STOP, Basta o Tutti Frutti. Cada artículo desarrolla un tema concreto para ayudarte a comprender las reglas, encontrar palabras y organizar mejores partidas.</p>${blogCards}<p><a href="/">Jugar a STOP</a> · <a href="/como-jugar">Consultar las reglas</a></p></main>`,
});

for (const page of pages) {
  const html = makeDocument(shell, page);
  const outputDir = page.route
    ? path.join(distPath, ...page.route.split("/").filter(Boolean))
    : distPath;
  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(path.join(outputDir, "index.html"), html, "utf8");
}

const homeHtml = fs.readFileSync(indexPath, "utf8");
const rootMatch = homeHtml.match(/<div\s+id=["']root["']>([\s\S]*?)<\/div>/i);
const homeRoot = rootMatch?.[1] ?? "";
const wordCount = homeRoot.replace(/<[^>]+>/g, " ").replace(/&[^;]+;/g, " ").trim().split(/\s+/).filter(Boolean).length;
if (wordCount < 150) throw new Error(`La portada prerenderizada tiene solo ${wordCount} palabras.`);

for (const route of ["/como-jugar", "/como-funciona", "/acerca", "/faq", "/contacto", "/estrategias", "/blog"]) {
  const output = path.join(distPath, ...route.split("/").filter(Boolean), "index.html");
  if (!fs.existsSync(output)) throw new Error(`No se generó el HTML de ${route}`);
  const html = fs.readFileSync(output, "utf8");
  if (!html.includes('data-prerendered="true"') || !html.includes("<h1>")) {
    throw new Error(`El HTML de ${route} no contiene contenido prerenderizado propio.`);
  }
}

for (const post of allPosts) {
  const output = path.join(distPath, "blog", post.slug, "index.html");
  if (!fs.existsSync(output)) throw new Error(`No se generó el artículo /blog/${post.slug}`);
  const html = fs.readFileSync(output, "utf8");
  if (!html.includes(escapeHtml(post.title)) || !html.includes('data-prerendered="true"')) {
    throw new Error(`El artículo /blog/${post.slug} no contiene su título y contenido.`);
  }
}

console.log(`[prerender] Portada: ${wordCount} palabras`);
console.log(`[prerender] Páginas informativas: ${staticPages.length}`);
console.log(`[prerender] Blog: ${allPosts.length} artículos + índice`);
console.log(`[prerender] Total de URLs prerenderizadas: ${pages.length}`);
