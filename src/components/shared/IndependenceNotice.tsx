/** Shown under the sign-in and platform pages: the simulator is independent and its data is made up. */
export const INDEPENDENCE_NOTICE =
  "Independent training simulator. Not affiliated with or endorsed by Microsoft or other software vendors. All organizations and data are fictional.";

export default function IndependenceNotice() {
  return (
    <p data-testid="independence-notice" className="max-w-md px-2 text-center text-[11px] leading-snug text-white/75">
      {INDEPENDENCE_NOTICE}
    </p>
  );
}
