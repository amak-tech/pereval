export function NetworkSources() {
  return (
    <p className="mt-2 text-xs text-mute">
      ASN по адресу выхода в интернет. VPN и корпоративная сеть могут изменить результат.
      Данные <a href="https://db-ip.com/" className="underline">DB-IP</a>,{" "}
      <a href="https://www.routeviews.org/" className="underline">Route Views</a> и{" "}
      <a href="https://www.nro.net/" className="underline">NRO</a>{" "}
      (<a href="https://creativecommons.org/licenses/by/4.0/" className="underline">CC BY 4.0</a>).
    </p>
  );
}
