import { motion, AnimatePresence } from "framer-motion";

type HelpStep = {
  title: string;
  body: string;
  target: "answers" | "time" | "hint" | "stop";
};

interface InGameHelpGuideProps {
  open: boolean;
  step: number;
  steps: HelpStep[];
  onNext: () => void;
  onSkip: () => void;
}

export function InGameHelpGuide({ open, step, steps, onNext, onSkip }: InGameHelpGuideProps) {
  const current = steps[step];
  if (!current) return null;

  return (
    <AnimatePresence>
      {open && (
        <motion.aside
          initial={{ opacity: 0, y: 18 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 18 }}
          role="dialog"
          aria-live="polite"
          aria-label="Ayuda durante la partida"
          className="fixed bottom-28 left-3 right-3 z-[70] mx-auto max-w-xl rounded-2xl border-2 border-cyan-400/60 bg-slate-950/95 p-4 text-white shadow-2xl"
        >
          <div className="mb-2 flex items-center justify-between gap-3">
            <p className="text-xs font-black uppercase tracking-wider text-cyan-300">
              Ayuda · {step + 1}/{steps.length}
            </p>
            <button type="button" onClick={onSkip} className="text-xs font-bold text-white/60 hover:text-white">
              Cerrar ayuda ✕
            </button>
          </div>
          <h3 className="text-base font-black">{current.title}</h3>
          <p className="mt-1 text-sm leading-relaxed text-white/80">{current.body}</p>
          <div className="mt-3 flex items-center justify-between gap-3">
            <button type="button" onClick={onSkip} className="text-xs font-bold text-white/50 hover:text-white/80">
              No necesito más ayuda
            </button>
            <button
              type="button"
              onClick={onNext}
              className="rounded-xl bg-cyan-400 px-4 py-2 text-sm font-black text-slate-950"
            >
              {step === steps.length - 1 ? "¡A jugar!" : "Siguiente"}
            </button>
          </div>
        </motion.aside>
      )}
    </AnimatePresence>
  );
}

export type { HelpStep };
