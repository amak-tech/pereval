export function IpRoute({ personal = false }: { personal?: boolean }) {
  const labels = personal ? ["Ноутбук", "Рабочий ПК", "Телефон"] : ["Вы", "Клиент 2", "Клиент 3"];
  const title = personal ? "Dedicated" : "Free и Pro";
  return (
    <figure className={personal ? "card-featured" : "card"}>
      <figcaption className="font-semibold">{title}</figcaption>
      <svg
        viewBox="0 0 344 136"
        role="img"
        aria-label={
          personal ? "Ваши устройства обращаются к Claude через один персональный IP" : "Разные клиенты обращаются к Claude через общий IP"
        }
        className="my-4 w-full text-[13px] font-medium"
      >
        <g fill="none" stroke="currentColor" strokeWidth="1.6" className={personal ? "text-accent" : "text-mute"}>
          <path d="M98 23 C137 23 111 68 152 68 M98 113 C137 113 111 68 152 68 M98 68 H152 M235 68 H271 m-6 -5 6 5 -6 5" />
        </g>
        {labels.map((label, i) => (
          <g key={label} transform={`translate(1 ${6 + i * 45})`}>
            <rect width="98" height="34" rx="9" className="fill-panel stroke-line" />
            <text x="49" y="22" textAnchor="middle" className="fill-ink">
              {label}
            </text>
          </g>
        ))}
        <rect x="144" y="43" width="92" height="50" rx="12" className={personal ? "fill-accent" : "fill-ink"} />
        <text x="190" y="73" textAnchor="middle" fill="white">
          {personal ? "Ваш IP" : "Общий IP"}
        </text>
        <rect x="278" y="51" width="65" height="34" rx="9" className="fill-panel stroke-line" />
        <text x="310" y="73" textAnchor="middle" className="fill-ink">
          Claude
        </text>
      </svg>
      <p className="text-[15px] text-mute">
        {personal
          ? "Вы решаете, какие устройства и сети могут использовать адрес. У каждого профиля свой доступ к одному серверу."
          : "Система старается сохранить выбранный узел. Его адрес разделяют несколько клиентов, а при отказе узла выход может измениться."}
      </p>
    </figure>
  );
}
