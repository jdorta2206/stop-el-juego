import { Layout } from "@/components/Layout";

const faqs = [
  {
    q: "¿Qué es STOP El Juego?",
    a: "Es un juego de palabras por categorías. En cada ronda recibes una letra y debes escribir respuestas que empiecen por ella y encajen en las categorías mostradas.",
  },
  {
    q: "¿Cómo empiezo una partida?",
    a: "Abre el juego, elige una modalidad disponible y sigue las indicaciones de la pantalla. Comprueba la letra y las categorías antes de empezar a escribir.",
  },
  {
    q: "¿Cuánto dura una ronda?",
    a: "El tiempo depende de la modalidad y de la configuración de la partida. El contador visible durante la ronda es la referencia válida.",
  },
  {
    q: "¿Qué ocurre cuando pulso STOP?",
    a: "En los modos que permiten detener la ronda, el control STOP cierra el tiempo de respuesta. Si nadie la termina antes, la ronda se cierra cuando llega a cero.",
  },
  {
    q: "¿Qué hace que una respuesta sea válida?",
    a: "Debe empezar por la letra de la ronda y corresponder a la categoría solicitada. Consulta las instrucciones de la partida cuando tengas dudas.",
  },
  {
    q: "¿Qué pasa si otro jugador escribe la misma respuesta?",
    a: "Al revelar la ronda, las respuestas coincidentes se marcan como repetidas.",
  },
  {
    q: "¿Puedo jugar sin otras personas?",
    a: "Sí. El modo individual permite jugar por tu cuenta contra la inteligencia artificial.",
  },
  {
    q: "¿Cómo invito a mis amigos?",
    a: "Entra en el modo multijugador, crea una sala y comparte el código que aparece para que otras personas puedan unirse.",
  },
  {
    q: "¿Necesito conexión a Internet?",
    a: "Sí. STOP es un juego online y necesita conexión para cargar la plataforma y utilizar las funciones de partida.",
  },
  {
    q: "¿Tengo que crear una cuenta?",
    a: "Puedes acceder como invitado cuando esa opción esté disponible. Iniciar sesión permite utilizar funciones vinculadas a tu cuenta.",
  },
  {
    q: "¿Puedo jugar desde un móvil?",
    a: "Sí. Puedes abrir STOP desde el navegador de un móvil, una tablet o un ordenador.",
  },
  {
    q: "¿Dónde encuentro ayuda?",
    a: "Consulta las guías del blog o escribe a dorynex@stopjuegodepalabras.com. También puedes utilizar el formulario de contacto.",
  },
];

export default function FAQ() {
  return (
    <Layout>
      <main className="max-w-3xl mx-auto px-4 py-12">
        <h1 className="text-4xl font-black text-white mb-4">Preguntas frecuentes sobre STOP El Juego</h1>
        <p className="text-white/75 leading-relaxed mb-8">
          Información práctica para empezar una partida y resolver las dudas habituales sobre el funcionamiento de STOP.
        </p>
        <div className="space-y-4">
          {faqs.map((item) => (
            <section key={item.q} className="bg-white/5 rounded-2xl p-5 border border-white/10">
              <h2 className="text-white font-bold text-lg mb-2">{item.q}</h2>
              <p className="text-white/75 leading-relaxed">{item.a}</p>
            </section>
          ))}
        </div>
        <nav aria-label="Más información" className="mt-10 flex flex-wrap gap-4 text-secondary">
          <a href="/" className="hover:underline">Jugar a STOP</a>
          <a href="/como-jugar" className="hover:underline">Cómo jugar</a>
          <a href="/blog" className="hover:underline">Blog</a>
          <a href="/contacto" className="hover:underline">Contacto</a>
        </nav>
      </main>
    </Layout>
  );
}
