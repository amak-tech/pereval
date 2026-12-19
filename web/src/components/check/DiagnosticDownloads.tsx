import { Download, Terminal } from "lucide-react";
import { CopyButton } from "@/components/CopyButton";

const systems = [
  ["windows", "Windows", "powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\\pereval-windows.ps1"],
  ["macos", "macOS", "bash pereval-macos.sh"],
  ["linux", "Linux", "bash pereval-linux.sh"],
] as const;

export function DiagnosticDownloads() {
  return (
    <section className="card scroll-mt-24 p-5 sm:p-6" id="scripts">
      <h2 className="m-0 flex items-center gap-2 text-lg font-semibold">
        <Terminal className="h-5 w-5 shrink-0 text-accent" aria-hidden />
        4. Диагностика на компьютере
      </h2>
      <p className="mt-2 text-sm text-mute">
        Скачайте файл, откройте терминал в папке загрузки и выполните команду для своей системы.
        Нужны curl и PowerShell 5.1+ на Windows или Bash на macOS и Linux. Для проверки DoT в Bash нужен openssl.
        Права администратора не требуются.
      </p>
      <p className="mt-2 text-sm">
        <strong>После запуска скрипт автоматически отправит отчёт в Перевал.</strong> В нём будут ОС, тип подключения,
        результаты и время проверок. По IP сервер определит оператора и ASN. В отчёт не записываются ваш IP,
        токены и данные аккаунта. Отчёт доступен администраторам 30 дней.
        Для проверки без отправки добавьте <code>-LocalOnly</code> в Windows или <code>--local</code> в Bash.
      </p>
      <div className="my-4 grid gap-3 lg:grid-cols-3">
        {systems.map(([os, title, command]) => (
          <div className="min-w-0 rounded-xl border border-line bg-bg p-3" key={os}>
            <a className="inline-flex items-center gap-2 font-semibold text-accent" download href={"/api/check/script?os=" + os}>
              <Download size={16} aria-hidden /> Скачать для {title}
            </a>
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
              <code className="break-all text-xs">{command}</code>
              <CopyButton value={command} />
            </div>
          </div>
        ))}
      </div>
      <p className="text-sm text-mute">
        Если Windows пометила файл как скачанный из интернета, проверьте его содержимое и источник,
        затем в свойствах файла выберите «Разблокировать». Если запуск запрещён администратором, используйте проверку в браузере.
      </p>
      <p className="mt-2 text-sm text-mute">
        Скрипт проверит системный DNS, UDP и TCP 53, DoT, Free DoH, прокси и HTTPS до контрольных сайтов.
        Ключ Pro вводить не нужно. Для прямого запроса без авторизации ответ REFUSED от Pro ожидаем.
        Маршрут подписчика проверяется через системные настройки.
      </p>
      <p className="mb-0 mt-2 text-sm text-mute">
        После отправки скопируйте ID вида <code>PV-…</code> и передайте его поддержке. Если отправить не удалось,
        приложите файл <code>pereval-*.txt</code> из текущей папки. Для сравнения повторите проверку через мобильную
        точку доступа и пришлите оба ID. Тип сети можно указать параметром <code>-Network mobile</code> в Windows
        или <code>--network mobile</code> в Bash.
      </p>
    </section>
  );
}
