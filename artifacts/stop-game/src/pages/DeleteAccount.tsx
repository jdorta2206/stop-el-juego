import { useState } from "react";

export default function DeleteAccount() {
  const [email, setEmail] = useState("");
  const [reason, setReason] = useState("");
  const [prepared, setPrepared] = useState(false);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const subject = encodeURIComponent("Eliminar mi cuenta — STOP! Juego de Palabras");
    const body = encodeURIComponent(
      `Hola,\n\nQuiero solicitar la eliminación de mi cuenta y de los datos asociados al juego STOP.\n\n` +
      `Email o nombre de usuario: ${email}\n\n` +
      `Motivo (opcional): ${reason}\n\n` +
      `Entiendo que la solicitud será revisada antes de ejecutar la eliminación.\n\nGracias.`
    );
    setPrepared(true);
    window.location.href = `mailto:dorynex@stopjuegodepalabras.com?subject=${subject}&body=${body}`;
  };

  return (
    <div className="min-h-screen bg-[hsl(222,47%,11%)] text-white px-6 py-12">
      <div className="max-w-2xl mx-auto">
        <h1 className="text-3xl font-black mb-2 text-[hsl(48,96%,57%)]">
          🗑️ Eliminar cuenta y datos
        </h1>
        <p className="text-white/50 text-sm mb-2">STOP! Juego de Palabras Online</p>
        <p className="text-white/60 mb-8">
          Desarrollador: <strong>Dorynex</strong> · Contacto:{" "}
          <a href="mailto:dorynex@stopjuegodepalabras.com" className="text-[hsl(48,96%,57%)] underline">
            dorynex@stopjuegodepalabras.com
          </a>
        </p>

        <section className="space-y-6 text-white/80 leading-relaxed mb-10">
          <div>
            <h2 className="text-xl font-bold text-white mb-2">¿Qué datos puedes solicitar que eliminemos?</h2>
            <p className="mb-3">La solicitud se refiere a los datos asociados a tu cuenta, que pueden incluir:</p>
            <ul className="list-disc pl-6 space-y-1 text-white/70">
              <li>Tu nombre de usuario y foto de perfil</li>
              <li>Los datos de perfil vinculados al inicio de sesión</li>
              <li>Tus puntuaciones, posición en el ranking e historial de partidas</li>
              <li>Tu lista de amigos y solicitudes pendientes</li>
              <li>Otros datos de juego asociados a tu identificador de jugador</li>
            </ul>
          </div>

          <div>
            <h2 className="text-xl font-bold text-white mb-2">Datos que podrían conservarse</h2>
            <p className="text-white/70">
              Es posible que debamos conservar determinados registros cuando exista una obligación legal o una razón legítima de seguridad. En ese caso, limitaremos la conservación a los datos necesarios para esa finalidad. Te informaremos si alguna categoría de datos no puede eliminarse inmediatamente y del motivo aplicable.
            </p>
          </div>

          <div>
            <h2 className="text-xl font-bold text-white mb-2">Suscripciones de Google Play</h2>
            <p className="text-white/70 mb-2">
              Eliminar tu cuenta de STOP no cancela por sí solo una suscripción contratada a través de Google Play. Si tienes una suscripción activa, cancélala desde Google Play antes de solicitar la eliminación para evitar futuros cobros.
            </p>
            <a
              href="https://play.google.com/store/account/subscriptions"
              target="_blank"
              rel="noopener noreferrer"
              className="text-[hsl(48,96%,57%)] underline"
            >
              Gestionar mis suscripciones de Google Play
            </a>
          </div>

          <div>
            <h2 className="text-xl font-bold text-white mb-2">Suscripciones de Stripe (Premium web)</h2>
            <p className="text-white/70">
              Si contrataste Premium desde la web mediante Stripe, enviar este correo no cancela por sí solo la suscripción ni confirma que la renovación se haya detenido. Indícalo en la solicitud y no consideres la suscripción cancelada hasta recibir confirmación del equipo. No incluyas datos de tarjeta ni información bancaria en el correo.
            </p>
          </div>

          <div>
            <h2 className="text-xl font-bold text-white mb-2">¿Cómo se tramita?</h2>
            <p className="text-white/70">
              Esta página no borra la cuenta automáticamente. Al pulsar el botón se prepara un correo, pero debes enviarlo desde tu aplicación de correo para que recibamos la solicitud. Revisaremos la petición y podremos pedirte información adicional para verificar que eres el titular de la cuenta antes de realizar una acción irreversible.
            </p>
          </div>
        </section>

        <div className="rounded-2xl border-2 border-[hsl(48,96%,57%)]/40 bg-[hsl(48,96%,57%)]/5 p-6">
          <h3 className="text-lg font-black text-[hsl(48,96%,57%)] mb-4">
            📧 Solicitud de eliminación
          </h3>

          {prepared ? (
            <div className="text-white/80">
              <p className="font-semibold mb-2">El correo se ha preparado; todavía tienes que enviarlo.</p>
              <p className="text-sm text-white/60">
                Si tu aplicación de correo no se abrió, envía manualmente un mensaje a{" "}
                <a href="mailto:dorynex@stopjuegodepalabras.com" className="text-[hsl(48,96%,57%)] underline">
                  dorynex@stopjuegodepalabras.com
                </a>{" "}
                con el asunto <strong>«Eliminar mi cuenta»</strong> e indica el email o nombre de usuario de STOP.
              </p>
              <button
                onClick={() => setPrepared(false)}
                className="mt-4 text-sm text-[hsl(48,96%,57%)] underline"
              >
                ← Volver al formulario
              </button>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label htmlFor="email" className="block text-sm font-semibold text-white/80 mb-1">
                  Email o nombre de usuario de tu cuenta *
                </label>
                <input
                  id="email"
                  type="text"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="Email o nombre de usuario"
                  className="w-full px-4 py-3 rounded-lg bg-black/40 border border-white/20 text-white placeholder-white/30 focus:outline-none focus:border-[hsl(48,96%,57%)]"
                />
              </div>

              <div>
                <label htmlFor="reason" className="block text-sm font-semibold text-white/80 mb-1">
                  Motivo (opcional)
                </label>
                <textarea
                  id="reason"
                  rows={3}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="Motivo de la solicitud (opcional)"
                  className="w-full px-4 py-3 rounded-lg bg-black/40 border border-white/20 text-white placeholder-white/30 focus:outline-none focus:border-[hsl(48,96%,57%)] resize-none"
                />
              </div>

              <div className="rounded-lg bg-red-500/10 border border-red-500/30 p-3 text-sm text-red-200">
                ⚠️ <strong>Importante:</strong> la eliminación es irreversible una vez verificada y ejecutada. Enviar el correo solo inicia la solicitud; no borra la cuenta en ese momento.
              </div>

              <button
                type="submit"
                className="w-full px-6 py-4 rounded-xl font-black text-base transition hover:opacity-90"
                style={{ background: "hsl(48,96%,57%)", color: "hsl(222,47%,11%)" }}
              >
                Preparar correo de solicitud
              </button>
            </form>
          )}
        </div>

        <div className="mt-10 flex gap-4 text-sm">
          <a href="/" className="text-[hsl(48,96%,57%)] hover:underline">← Volver al juego</a>
          <span className="text-white/30">·</span>
          <a href="/privacidad" className="text-[hsl(48,96%,57%)] hover:underline">Política de privacidad</a>
          <span className="text-white/30">·</span>
          <a href="/terminos" className="text-[hsl(48,96%,57%)] hover:underline">Términos de uso</a>
        </div>
      </div>
    </div>
  );
}
