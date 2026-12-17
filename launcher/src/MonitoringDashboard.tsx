import { useEffect, useState } from "react";
import type { Language, LauncherApi, MonitoringSnapshot } from "./types";

const english = {
  title: "Monitoring", launcher: "Launcher · main process", daemon: "Responses daemon",
  cpu: "CPU · one logical core", ram: "Resident memory", uptime: "Uptime",
  http: "Active HTTP requests", browser: "Browser turns (incl. external)",
  occupied: "Local physical slots", queued: "Local admission queue", accepting: "Accepting turns",
  yes: "Yes", no: "No", unavailable: "Unavailable", loading: "Collecting metrics…",
  stale: "Refresh failed; last sample shown.", updated: "Updated {time}",
  scope: "Local process metrics only. CPU may exceed 100%. Browser and tunnel process memory is excluded.",
};
const portuguese: typeof english = {
  title: "Monitoramento", launcher: "Launcher · processo principal", daemon: "Daemon Responses",
  cpu: "CPU · um núcleo lógico", ram: "Memória residente", uptime: "Tempo em execução",
  http: "Requisições HTTP ativas", browser: "Turnos no navegador (incl. externos)",
  occupied: "Vagas físicas locais", queued: "Fila de admissão local", accepting: "Aceitando turnos",
  yes: "Sim", no: "Não", unavailable: "Indisponível", loading: "Coletando métricas…",
  stale: "Falha na atualização. Exibindo a última amostra.", updated: "Atualizado às {time}",
  scope: "Métricas de processos locais. A CPU pode ultrapassar 100%. A memória dos processos do navegador e do túnel não está incluída.",
};

export function MonitoringDashboard({ api, language }: { api: LauncherApi | undefined; language: Language }) {
  const copy = language === "pt-BR" ? portuguese : english;
  const [snapshot, setSnapshot] = useState<MonitoringSnapshot | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        if (!api?.getMonitoring) throw new Error("Monitoring unavailable");
        const next = await api.getMonitoring();
        if (!disposed) { setSnapshot(next); setFailed(false); }
      } catch {
        if (!disposed) setFailed(true);
      } finally {
        if (!disposed) timer = setTimeout(poll, 3_000);
      }
    };
    void poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, [api]);
  const number = new Intl.NumberFormat(language, { maximumFractionDigits: 1 });
  const value = (n: number | null | undefined, suffix = "") => n == null ? "—" : number.format(n) + suffix;
  const memory = (n: number | null | undefined) => n == null ? "—" : value(n / 1_048_576, " MiB");
  const duration = (n: number | null | undefined) => n == null ? "—" : n < 60
    ? value(Math.floor(n), " s") : n < 3600 ? value(Math.floor(n / 60), " min") : value(n / 3600, " h");
  const daemon = snapshot?.daemon;
  const metrics = (process: MonitoringSnapshot["launcher"] | null | undefined) => [
    [copy.cpu, value(process?.cpuPercent, "%")],
    [copy.ram, memory(process?.rssBytes)],
    [copy.uptime, duration(process?.uptimeSeconds)],
  ];
  const rows = [
    ...metrics(daemon),
    [copy.http, value(daemon?.httpTurns)],
    [copy.browser, value(daemon?.browserTurns)],
    [copy.occupied, daemon?.localOccupied == null || daemon.localCapacity == null
      ? "—" : value(daemon.localOccupied) + " / " + value(daemon.localCapacity)],
    [copy.queued, value(daemon?.queued)],
    [copy.accepting, daemon?.accepting == null ? "—" : daemon.accepting ? copy.yes : copy.no],
  ];
  return <section className="monitoring-dashboard" aria-label={copy.title}>
    <div className="section-heading"><span>{copy.title}</span></div>
    <p className="monitoring-status" role="status">
      {failed ? snapshot ? copy.stale : copy.unavailable : !snapshot ? copy.loading
        : copy.updated.replace("{time}", new Date(snapshot.sampledAt).toLocaleTimeString(language))}
    </p>
    <div className="monitoring-grid">
      {[[copy.launcher, metrics(snapshot?.launcher)], [copy.daemon, rows]].map(([title, data]) =>
        <article className="monitoring-card" key={title as string}>
          <h3>{title as string}</h3>
          {title === copy.daemon && snapshot && !daemon ? <p>{copy.unavailable}</p> :
            <dl>{(data as string[][]).map(([label, metric]) =>
              <div key={label}><dt>{label}</dt><dd>{metric}</dd></div>)}</dl>}
        </article>)}
    </div>
    <p className="monitoring-status">{copy.scope}</p>
  </section>;
}
