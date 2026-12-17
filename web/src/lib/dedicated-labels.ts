export const dedicatedStates: Record<string, string> = {
  ordering: "Заказываем сервер",
  booting: "Ожидаем запуска",
  installing: "Настраиваем DNS и TLS",
  verifying: "Проверяем подключение",
  pending: "Ожидает создания",
  provisioning: "Подготовка сервера",
  ready: "Сервер готов",
  error: "Требуется проверка",
  suspended: "Приостановлен",
  expired: "Срок закончился",
};

export function syncLabel(sync: string | undefined) {
  return sync === "applied" ? "Настройки применены" : sync === "failed" ? "Ошибка применения" : "Ожидаем применения";
}

export function domainLabel(status: string, enabled: boolean, sync: string | undefined) {
  if (status === "restricted") return "Ограничен правилами сервиса";
  return enabled ? syncLabel(sync) : "Отключён";
}
