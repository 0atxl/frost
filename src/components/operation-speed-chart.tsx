import { Liveline } from "liveline";

export default function OperationSpeedChart({ points, speed, theme, paused, tone }: {
  points: { time: number; value: number }[];
  speed: number;
  theme: "dark" | "light";
  paused: boolean;
  tone: "running" | "paused" | "error" | "neutral";
}) {
  // Liveline observes prefers-reduced-motion and snaps instead of interpolating.
  const colors = theme === "dark"
    ? { running: "#8edba1", paused: "#f2c477", error: "#ff9c97", neutral: "#a5a5ac" }
    : { running: "#247038", paused: "#91600b", error: "#aa3038", neutral: "#686870" };
  return <Liveline
    data={points}
    value={speed}
    theme={theme}
    color={colors[tone]}
    paused={paused}
    window={20}
    grid={false}
    badge={false}
    badgeTail={false}
    fill={false}
    pulse={false}
    momentum={false}
    scrub={false}
    showValue={false}
    degen={false}
    lineWidth={1.7}
    padding={{ top: 7, right: 7, bottom: 7, left: 7 }}
  />;
}
