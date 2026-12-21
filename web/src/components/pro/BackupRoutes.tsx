import Link from "next/link";
import { ArrowRight, ChevronRight, Globe2, MonitorSmartphone, Server } from "lucide-react";

function ConnectionPath({ mirror = false }: { mirror?: boolean }) {
  const arrow = (
    <span className="flex flex-1 items-center text-accent">
      <span className="flex-1 border-t border-dashed border-current" />
      <ChevronRight className="-ml-2 h-3.5 w-3.5" />
    </span>
  );
  return (
    <div className="relative mt-4 grid grid-cols-3 text-center text-xs font-medium sm:text-sm">
      <div aria-hidden className="absolute inset-x-1/6 top-0 flex h-10 items-center gap-14 px-7">
        {arrow}
        {mirror && arrow}
      </div>
      <span>
        <MonitorSmartphone className="mx-auto mb-2 h-10 w-10 rounded-xl bg-accent-soft p-2 text-accent" aria-hidden />
        Ваше<br />устройство
      </span>
      {mirror && (
        <span>
          <Server className="mx-auto mb-2 h-10 w-10 rounded-xl bg-accent p-2 text-accent-ink" aria-hidden />
          Зеркало<br />в России
        </span>
      )}
      <span className="col-start-3">
        <Globe2 className="mx-auto mb-2 h-10 w-10 rounded-xl bg-accent-soft p-2 text-accent" aria-hidden />
        Узел Pro<br />за рубежом
      </span>
    </div>
  );
}

export function BackupRoutes() {
  return (
    <section id="backup-dns" aria-labelledby="backup-dns-h" className="wrap grid scroll-mt-24 items-center gap-8 pt-16 sm:pt-24 lg:grid-cols-2 lg:gap-14">
      <div>
        <p className="eyebrow m-0 mb-3">Входит в Pro</p>
        <h2 id="backup-dns-h" className="m-0 text-[clamp(24px,3.6vw,34px)] font-semibold leading-[1.15] tracking-[-0.03em]">
          Резервные узлы в России
        </h2>
        <p className="mt-4 leading-relaxed text-mute">
          Если связь с зарубежным узлом нестабильна, выберите резервный DNS в кабинете и обновите настройки на устройстве.
        </p>
        <p className="mt-3 leading-relaxed text-mute">
          Устройство подключится к зеркалу в России. Сервисы из каталога по-прежнему увидят IP узла в Европе или США.
        </p>
        <p className="mt-3 leading-relaxed text-mute">
          При сбое зеркала или зарубежного узла резервный DNS автоматически подберёт другую доступную пару для новых подключений.
        </p>
        <Link href="/account" className="mt-5 inline-flex items-center gap-2 font-medium text-accent hover:underline">
          Выбрать DNS в кабинете <ArrowRight className="h-4 w-4" aria-hidden />
        </Link>
      </div>
      <div className="card divide-y divide-line">
        <div className="pb-5">
          <h3 className="m-0 text-[15px] font-semibold">Основной DNS</h3>
          <ConnectionPath />
        </div>
        <div className="pt-5">
          <h3 className="m-0 text-[15px] font-semibold text-accent">Резервный DNS · Россия</h3>
          <ConnectionPath mirror />
        </div>
      </div>
    </section>
  );
}
