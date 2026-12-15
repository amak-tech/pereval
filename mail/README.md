# Почта Перевала

Docker Mailserver запускается на CP в отдельном Compose-проекте `pereval-mail`
в `/opt/pereval-mail`. SMTP между серверами работает на 25, отправка клиентами
через STARTTLS на 587, IMAP через TLS на 993. Для всех клиентов имя сервера
`mail.pereval.top`. До первого деплоя добавьте DNS-запись `A mail.pereval.top` с публичным IPv4 CP.
Certbot выпускает отдельный сертификат Let's Encrypt по HTTP-01 через
действующий ACME webroot nginx. Таймер `pereval-mail-cert.timer` проверяет
сертификат дважды в день. Docker Mailserver следит за обновлением сертификата
в томе `pereval-mail_mail-certificates`. Журнал выпуска и продления доступен
через `journalctl -u pereval-mail-cert.service`.

Workflow `Mail (pereval.top)` запускается при изменениях в этой папке в
`main` и вручную. Он использует существующие `CP_HOST`, `CP_SSH_USER` и
`CP_SSH_KEY`. В GitHub Actions Secrets задаются однострочные пароли
`MAIL_ADMIN_PASSWORD` и `MAIL_SUPPORT_PASSWORD`. После ротации секретов
запустите workflow вручную. Деплой обновляет оба ящика и алиас
`abuse@pereval.top → support@pereval.top`, затем проверяет их в контейнере.

Почта и состояние хранятся в именованных томах `pereval-mail_mail-data` и
`pereval-mail_mail-state`. Конфигурация с хэшами паролей находится в
`/opt/pereval-mail/config`. Сохраняйте эти каталоги и тома при резервном
копировании почты.

## DNS после первого деплоя

- Добавьте `MX 10 mail.pereval.top.`
  для `pereval.top`. Проверьте доступность TCP/25 снаружи и исходящий TCP/25
  на CP. У провайдера CP задайте PTR на `mail.pereval.top`.
- DKIM использует RSA-ключ из секрета GitHub Actions `MAIL_DKIM_PRIVATE_KEY`
  в формате PEM. Опубликуйте производный публичный ключ как TXT
  `mail._domainkey.pereval.top` со значением `v=DKIM1; k=rsa; p=<base64>`.
- Опубликуйте одну SPF-запись TXT для `pereval.top`, включив CP и
  действующие источники почты домена. Для отправки только с опубликованного
  MX подойдёт `v=spf1 mx ~all`.
- Начальная запись DMARC для `_dmarc.pereval.top` —
  `v=DMARC1; p=none; rua=mailto:admin@pereval.top`.
  Проверьте SPF, DKIM и DMARC по заголовкам письма, доставленного внешнему
  получателю.

SMTP сайта и фоновых задач по-прежнему управляется секретами workflow Web.

Исходящая почта Docker Mailserver передаётся в SendPulse
(`smtp-pulse.com:2525`, STARTTLS с проверкой сертификата). Задайте логин
и пароль SMTP в GitHub Actions Secrets `MAIL_RELAY_USERNAME` и
`MAIL_RELAY_PASSWORD`. Деплой проверяет вход в SendPulse до применения
конфигурации и загружает учётные данные в закрытую карту Postfix на CP.
