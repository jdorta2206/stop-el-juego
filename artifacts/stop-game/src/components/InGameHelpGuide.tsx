import { motion, AnimatePresence } from "framer-motion";

export type HelpStep = {
  title: string;
  body: string;
  target: "answers" | "time" | "hint" | "stop";
};

interface InGameHelpGuideProps {
  open: boolean;
  step: number;
  steps: HelpStep[];
  lang: string;
  onNext: () => void;
  onSkip: () => void;
}

export function InGameHelpGuide({ open, step, steps, lang, onNext, onSkip }: InGameHelpGuideProps) {
  const current = steps[step];
  if (!current) return null;
  const copy = lang === "en"
    ? { help: "HELP", close: "Close help ✕", skip: "I don't need more help", next: "Next", done: "Let's play!" }
    : lang === "pt"
      ? { help: "AJUDA", close: "Fechar ajuda ✕", skip: "Já não preciso de ajuda", next: "Seguinte", done: "Vamos jogar!" }
      : lang === "fr"
        ? { help: "AIDE", close: "Fermer l'aide ✕", skip: "Je n'ai plus besoin d'aide", next: "Suivant", done: "On joue !" }
        : { help: "AYUDA", close: "Cerrar ayuda ✕", skip: "No necesito más ayuda", next: "Siguiente", done: "¡A jugar!" };

  return (
    <AnimatePresence>
      {open && (
        <motion.aside
          initial={{ opacity: 0, y: 18 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 18 }}
          role="dialog"
          aria-live="polite"
          aria-label={copy.help}
          className="fixed top-28 left-3 right-3 z-[70] mx-auto max-w-xl rounded-2xl border-2 border-cyan-400/60 bg-slate-950/95 p-4 text-white shadow-2xl"
        >
          <div className="mb-2 flex items-center justify-between gap-3">
            <p className="text-xs font-black uppercase tracking-wider text-cyan-300">
              {copy.help} · {step + 1}/{steps.length}
            </p>
            <button type="button" onClick={onSkip} className="text-xs font-bold text-white/60 hover:text-white">
              {copy.close}
            </button>
          </div>
          <h3 className="text-base font-black">{current.title}</h3>
          <p className="mt-1 text-sm leading-relaxed text-white/80">{current.body}</p>
          <div className="mt-3 flex items-center justify-between gap-3">
            <button type="button" onClick={onSkip} className="text-xs font-bold text-white/50 hover:text-white/80">
              {copy.skip}
            </button>
            <button
              type="button"
              onClick={onNext}
              className="rounded-xl bg-cyan-400 px-4 py-2 text-sm font-black text-slate-950"
            >
              {step === steps.length - 1 ? copy.done : copy.next}
            </button>
          </div>
        </motion.aside>
      )}
    </AnimatePresence>
  );
}
