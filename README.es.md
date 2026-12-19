<h1 align="center">ClaudeRipple</h1>

<p align="center"><a href="README.md">English</a> · <a href="README.ko.md">한국어</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <b>Español</b> · <a href="README.pt-BR.md">Português (BR)</a></p>

<p align="center">
  <b>El chat sigue siendo Claude. Solo Code pasa a GPT.</b><br>
  El ajuste propio de Claude Desktop para usar otros modelos cambia <b>toda la app</b>, y con ella se van el chat,
  Remote Control desde el teléfono y los conectores.<br>ClaudeRipple no desactiva nada: mantienes la sesión iniciada en tu
  suscripción de Claude mientras GPT, DeepSeek, Kimi, Grok<br>o cualquiera de más de 400 modelos responden en la
  <b>pestaña Code</b>. Y también Claude dentro de la <b>app de Codex</b> y de <b>Codex CLI</b>.
</p>

<p align="center">
  <a href="https://apps.apple.com/es/app/id6823063731"><img height="40" alt="App Store" src="https://img.shields.io/badge/App%20Store-Descargar-0D96F6?style=for-the-badge&logo=apple&logoColor=white"></a>
  <a href="https://play.google.com/store/apps/details?id=com.clauderipple.remote&hl=es"><img height="40" alt="Google Play" src="https://img.shields.io/badge/Google%20Play-Descargar-01875F?style=for-the-badge&logo=googleplay&logoColor=white"></a>
  <a href="https://discord.gg/R8ZgGSNHjw"><img height="40" alt="Discord" src="https://img.shields.io/badge/Discord-Unirse-5865F2?style=for-the-badge&logo=discord&logoColor=white"></a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/clauderipple"><img alt="npm" src="https://img.shields.io/npm/v/clauderipple?label=npm"></a>
  <img alt="Alpha" src="https://img.shields.io/badge/status-alpha-orange">
  <a href="LICENSE"><img alt="GPL-3.0" src="https://img.shields.io/badge/license-GPL--3.0-blue"></a>
  <img alt="macOS" src="https://img.shields.io/badge/macOS-arm64%20%7C%20x64-black">
  <img alt="Windows" src="https://img.shields.io/badge/Windows-arm64%20%7C%20x64-0078D4">
  <img alt="Linux" src="https://img.shields.io/badge/Linux-x64%20(systemd)-FCC624">
  <img alt="Node" src="https://img.shields.io/badge/node-24%2B-success">
  <a href="README.md"><img alt="English" src="https://img.shields.io/badge/docs-English-blue"></a>
</p>

<p align="center">
  <a href="https://github.com/PBJ-2/clauderipple/releases/download/v0.9.0/clauderipple-demo.mp4"><img src="docs/media/demo.webp" width="880" alt="Recorrido de un minuto: otros modelos en el propio menú de modelos de Claude Desktop, el esfuerzo ajustado en cada prompt y cada subagente enviado al modelo adecuado. Haz clic para ver el vídeo completo."></a><br>
  <sub>Recorrido de un minuto: otros modelos en el propio menú de modelos de Claude Desktop, el esfuerzo ajustado en cada prompt y cada subagente enviado al modelo adecuado. Haz clic para ver el vídeo completo.</sub>
</p>

<table align="center">
  <tr>
    <td align="center" width="34%"><img src="docs/media/picker.png" width="300" alt="GPT, DeepSeek, GLM y Gemini en el propio menú de modelos de Claude Desktop"><br><sub>GPT, DeepSeek, GLM y Gemini en el propio menú de modelos de Claude Desktop</sub></td>
    <td align="center" width="66%"><img src="docs/media/answer.png" alt="GPT-6 Astra trabajando en la pestaña Code, con cada solicitud registrada a la derecha"><br><sub>GPT-6 Astra trabajando en la pestaña Code, con cada solicitud registrada a la derecha</sub></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="docs/media/subagents.png" alt="Subagentes con DeepSeek y GLM, identificados en el panel de tareas"><br><sub>Subagentes con DeepSeek y GLM, identificados en el panel de tareas</sub></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="docs/media/mod-band.png" alt="El mod ripple: esfuerzo, contexto, temporizador de caché y qué modelo respondió, con su acierto de caché"><br><sub>El mod ripple: esfuerzo, contexto, temporizador de caché y qué modelo respondió, con su acierto de caché</sub></td>
  </tr>
  <tr>
    <td align="center" width="50%"><img src="docs/media/mod-alerts.png" alt="Avisos cuando la caché se enfría o un límite está cerca, y una oferta de compactación"><br><sub>Avisos cuando la caché se enfría o un límite está cerca, y una oferta de compactación</sub></td>
    <td align="center" width="50%"><img src="docs/media/mod-settings.png" alt="Ajustes rápidos: esfuerzo automático, el juez, modos de workers"><br><sub>Ajustes rápidos: esfuerzo automático, el juez, modos de workers</sub></td>
  </tr>
</table>

---

## 1P, no 3P: la diferencia por la que existe este proyecto

Claude Desktop ya incluye una forma oficial de usar otros modelos: el ajuste de **gateway
de inferencia**, lo que la app llama modo de terceros o **3P**. Activarlo no es una
elección por sesión. Al arrancar, cambia **toda la app** a otro modo de despliegue, y
ese modo es otro producto:

- La ventana deja de cargar `claude.ai` y carga en su lugar un paquete local. Las
  llamadas a `/api/` y `/v1/` de claude.ai responden `custom_3p_not_available` 503.
- El "chat" ya no es el chat de claude.ai. Es una sesión de agente local de Claude Code.
- Remote Control y las sesiones laterales se desactivan por completo
  (`shouldEnableSessionsBridge()` devuelve false).
- Los conectores de claude.ai de la propia Anthropic, Claude Design, la continuidad en
  dispositivos móviles y la búsqueda en el chat desaparecen con él.

No hay término medio. "El chat en Claude y Code en el gateway" es imposible para
cualquiera, porque el modo 1P no enruta absolutamente nada a través del gateway. (Todo
esto se ha extraído del propio paquete de la app; consulta [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) §2).

**ClaudeRipple nunca toca ese ajuste.** La app mantiene la sesión iniciada en tu
suscripción de Claude en modo 1P, y otro modelo responde en la pestaña Code y en sus
subagentes, con su nombre real en el selector de modelos y con el esfuerzo de
razonamiento que elegiste. No cambias tu cuenta de Claude por una de GPT. Conservas
las dos, en una sola app.

Quedarse en 1P tiene tres consecuencias, y ninguna herramienta basada en el gateway puede ofrecer ninguna de ellas:

- **Programa desde el teléfono, con GPT.** Remote Control está desactivado en 3P. Aquí
  está activado, así que puedes elegir un modelo, enviar una tarea desde el teléfono y
  ver cómo llegan los commits.
- **Conectores activos mientras trabaja otro modelo.** 3P sustituye las llamadas a
  claude.ai por stubs, y con ellas caen los conectores de la propia Anthropic. Lee un
  documento de Google Drive y deja que GPT escriba el código.
- **Sesiones en la nube y laterales.** Desaparecen en 3P. Aquí siguen intactas.

Si pagas Claude, 3P no es una opción: tira a la basura la mitad de la suscripción
que estás pagando. Esta es la única forma de conservarla y, aun así, elegir el
modelo.

## Preguntas frecuentes

### ¿Puedo usar GPT en la app Claude Desktop?

Sí, en la **pestaña Code** y sus subagentes. Instala ClaudeRipple, inicia sesión con una
suscripción ChatGPT Plus o Pro, y GPT (GPT-6 Sol, Luna, Astra, GPT-5.6 Terra y el resto)
aparece con su nombre real en el selector de modelos, con el esfuerzo de razonamiento
que elijas. La app en sí no se modifica ni se cambia a ningún otro modo. La pestaña
general de **chat** sigue siendo Claude: ninguna herramienta puede redirigirla sin pasar
toda la app al modo gateway (consulta [1P, no 3P](#1p-no-3p-la-diferencia-por-la-que-existe-este-proyecto)).

### ¿Cómo uso GPT en Claude Code?

La misma instalación sirve para la CLI `claude` en la terminal. ClaudeRipple es un proxy local
que Claude Code usa mediante dos líneas en `~/.claude/settings.json`, así que tus
skills, hooks, servidores MCP, `CLAUDE.md` y subagentes siguen funcionando mientras
responde otro modelo.

### ¿Tengo que activar el ajuste de "inferencia de terceros" (gateway) de Claude Desktop?

No, y no deberías. Ese ajuste pasa toda la app al modo 3P, que deja de cargar
claude.ai, sustituye el chat por una sesión de agente local y desactiva Remote Control.
ClaudeRipple nunca lo toca.

### ¿Perderé el chat de claude.ai, Remote Control o mis conectores?

No. La app mantiene la sesión iniciada en tu suscripción de Claude, así que el chat,
Remote Control desde el teléfono, las sesiones en la nube y los conectores de la propia
Anthropic siguen funcionando. Ese es precisamente el sentido de quedarse en 1P.

### ¿Puedo seguir usando el propio Claude?

Sí. La asignación de modelos funciona por nombre de modelo: deja un nombre asignado a
Claude y responderá Claude. La mayoría de la gente asigna uno o dos nombres a GPT y deja
el resto como está.

### ¿Necesito una clave de API de OpenAI?

No. Sirve cualquier plan de ChatGPT que incluya Codex: Plus, Pro y Business, y Enterprise o
Edu si el administrador del espacio de trabajo ha activado Codex. Inicias sesión desde la
app y no interviene ninguna clave de API. Se aplican los límites de uso del plan; cuando se
agotan, se siguen usando los créditos de Codex que hayas comprado. Las claves de API son
para los demás proveedores (DeepSeek, Kimi, GLM, OpenRouter y cualquier otro con un
endpoint compatible con Anthropic u OpenAI).

### ¿Qué modelos puedo usar?

GPT con una suscripción de ChatGPT, y DeepSeek, Kimi, GLM, Grok, Qwen y más de 400
modelos más a través de OpenRouter o de una clave de API directa. Los modelos de Claude
siguen funcionando como siempre.

### ¿Funciona en Windows?

Sí, en Windows y macOS, arm64 y x64. La instalación, el panel, el reinicio y la
desinstalación se han medido en Windows 11 arm64; el runtime x64 se ha medido con
emulación. Linux también funciona donde haya una sesión de usuario de systemd: la
instalación, una solicitud de la pestaña Code a través del router, un reinicio en mitad
de una respuesta en streaming y la desinstalación se han medido en Ubuntu 24.04 x64 con
Claude Desktop 2.2553.13, igual que el modo selector: los modelos de `cli.extraModels`
aparecen en el selector de la pestaña Code junto a los de Claude.

### ¿Se envía mi código a algún otro sitio?

No. El proxy se ejecuta en tu propio equipo. Las solicitudes van al proveedor que
configuraste y a ningún otro sitio, y las credenciales se quedan en tu directorio
personal. Consulta [Privacidad](#privacidad).

### ¿Cómo vuelvo a la conexión propia de Claude sin desinstalar?

Ejecuta `clauderipple direct on` (desde un checkout: `npm run cli -- direct on`), o pulsa **Usar la conexión predeterminada de Claude** (el botón de la parte superior de la página **Clientes** del panel). Claude Desktop y Claude Code dejan entonces de pasar por ClaudeRipple; el router, su certificado y tus ajustes se quedan donde están. Cierra Claude Desktop por completo y vuelve a abrirlo, e inicia sesiones nuevas de Claude Code: ambos leen la conexión solo al arrancar. ClaudeRipple nunca los cierra, abre ni reinicia por ti; tú decides cuándo. `clauderipple direct off`, o el mismo botón, lo revierte. Mientras está activado, los demás modelos no están disponibles. El panel separa dos cosas: lo que dicen los ajustes y lo que está en efecto (una comprobación en vivo del camino por ClaudeRipple y cuándo pasó por él la última solicitud).

### ClaudeRipple no está en marcha y Claude Code no arranca. ¿Cómo recupero Claude?

Mientras `settings.json` apunte a ClaudeRipple, Claude Code necesita que el router esté activo, incluidos los modelos oficiales. En una terminal normal (no dentro de Claude Code), vuelve a iniciarlo (`npm start`) o vuelve a la conexión propia de Claude con `npm run cli -- direct on`, que solo edita archivos locales y funciona con el router parado. Después vuelve a abrir Claude tú mismo.

Si ni eso se puede ejecutar (por ejemplo, ya no existe el checkout), abre `~/.claude/settings.json` y borra `HTTPS_PROXY` y `NODE_EXTRA_CA_CERTS` del bloque `env`; los archivos `settings.json.bak-clauderipple-*` de al lado son copias anteriores para comparar. Vuelve a abrir Claude después.

### ¿Y si api.anthropic.com solo es accesible a través de un proxy (Clash, una pasarela corporativa)?

Indícalo en `config.json` (`clauderipple config` imprime su ruta) y reinicia:

```json
{ "upstreamProxy": "http://127.0.0.1:7890" }
```

Entonces el router llega a `api.anthropic.com`, y a los proveedores a los que se conecta él mismo, a través de ese proxy `http://` o `https://`; el loopback y tus entradas de `NO_PROXY` nunca pasan por el proxy. Sin el ajuste usa el `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` de su propio proceso, que un router iniciado por launchd o systemd no hereda de tu shell, así que escríbelo en el archivo. Un proxy que apunta al propio router se ignora, y `socks5://` no está soportado. Los proveedores que llaman a `fetch` directamente (ChatGPT, por ejemplo) y la entrada OpenAI no lo usan. Una red que responde `403 Request not allowed` a una conexión directa es el motivo habitual.

### ¿Me suspenderán la cuenta de Claude? ¿Va en contra de los términos de Anthropic?

Lo que ClaudeRipple hace con Claude es poco y verificable: una solicitud que se queda en
Claude sale de tu equipo byte a byte tal como la envió Claude Code, y una solicitud
redirigida a GPT o a otro proveedor nunca llega a Anthropic. Funciona mediante los ajustes
de proxy y certificados que Claude Code documenta para redes corporativas (`HTTPS_PROXY`,
`NODE_EXTRA_CA_CERTS` — [Enterprise network configuration](https://code.claude.com/docs/en/corporate-proxy)),
no parcheando la app. Los casos de cuentas suspendidas que se han reportado se refieren a
la dirección contraria: el inicio de sesión de una suscripción de Claude usado desde
**otro** programa. ClaudeRipple tiene una función opcional de ese tipo: Claude dentro de
Codex usando el inicio de sesión de tu suscripción. Ese uso está sujeto a los términos de
Anthropic; con una clave de API de Anthropic, la cuestión no se plantea. Rotar varias
suscripciones de Claude también es decisión tuya conforme a esos términos. Solo Anthropic
puede decir cómo trata una cuenta, así que nada de lo que se dice aquí es una promesa.

### ¿Y Gemini con una cuenta de Google?

Usa el **Agente de Antigravity**. Ejecuta Gemini (y los modelos de Claude que ofrece la
cuota de Antigravity) mediante la CLI oficial de Antigravity de Google, sin modificar, como
el agente detrás de una sesión de la pestaña Code o de un worker. Instala Antigravity CLI en
el equipo donde se ejecuta el router, ejecuta `agy` una vez allí para iniciar sesión y
luego añade **Agente de Antigravity** en **Proveedores** en el panel. Sus modelos aparecen
en el selector como `agy-<model>`. El inicio de sesión se queda dentro de `agy`:
ClaudeRipple no guarda ninguna credencial de Google para ello.

Esto se mantiene dentro de lo que permiten los [términos de Antigravity](https://antigravity.google/terms)
(sección 6): envolver el agente sin modificar en otra interfaz mediante el Agent Client
Protocol, y llamarlo como herramienta o subagente desde otro harness. Cada turno es un
mensaje al propio agente de Antigravity, que trabaja con su propio prompt de sistema, sus
herramientas y su bucle de agente en la carpeta de la sesión. El prompt de sistema y las
definiciones de herramientas de Claude Code no se transmiten, y Claude Code nunca maneja
Antigravity como un simple modelo.

Qué funciona en una sesión de Gemini:

- **Una sola conversación, de principio a fin.** Una sesión de la pestaña Code mantiene la
  misma conversación de Antigravity a través de la compactación, un reinicio del router,
  Esc y un cambio de modelo.
- **Las tarjetas de Claude.** Las preguntas, las solicitudes de permiso, los planes y la
  lista de tareas de Antigravity se muestran como las propias tarjetas de la app de Claude.
  Un mensaje que envíes a mitad de turno llega al turno en curso.
- **Workers en segundo plano.** La sesión delega en tus workers de ClaudeRipple con las
  mismas reglas que Claude y termina su turno; cada informe llega después como un turno
  nuevo, igual que con los agentes en segundo plano de Claude.
- **Algunas herramientas de la app de Claude.** Puede listar otras sesiones y enviarles
  mensajes, iniciar una sesión, publicar o actualizar una página de artefacto, abrir un
  panel, y abrir o leer una página en el navegador de la app. Las imágenes y los archivos
  que crea se abren en la app y en tu teléfono.
- **Tus instrucciones.** Recibe tu `CLAUDE.md` y tus archivos de memoria.

Límites: el panel de iOS Simulator, hacer clic o escribir en el navegador de la app, y los
ajustes y la gestión de sesiones de la app no están disponibles en una sesión de Gemini;
delégalos en un worker de Claude. Los subagentes propios de Antigravity están desactivados
salvo que los permitas en los ajustes del proveedor.

La opción aparte de **Inicio de sesión de Antigravity** del proveedor de la API de Gemini
envía credenciales OAuth directamente desde el router: los [términos de Antigravity](https://antigravity.google/terms)
de Google (sección 6) y las [preguntas frecuentes de Gemini CLI](https://geminicli.com/docs/resources/faq/)
califican de incumplimiento usar esas credenciales desde otro programa. En febrero de 2026,
Google suspendió cuentas usadas de esta forma (la suspensión también les cortó el acceso a
Gemini CLI y a Code Assist) y [afirmó](https://github.com/google-gemini/gemini-cli/discussions/20632)
que, ante una segunda infracción, la suspensión es permanente. ClaudeRipple ofrece este
inicio de sesión porque otros lo hacen y hubo quien lo pidió, muestra esta advertencia
antes de empezar y no hace nada para ocultar el tráfico. Si decides usarlo, hazlo con una
cuenta secundaria; la vía segura es el Agente de Antigravity descrito arriba.

### ¿Puedo usar varias cuentas de ChatGPT?

Sí. Cada `clauderipple login` (o **+ Añadir cuenta de ChatGPT** en el panel) añade una.
Cuando una cuenta alcanza su límite de uso, la misma solicitud pasa a la siguiente cuenta y
la agotada descansa hasta que se restablece su ventana; una conversación se mantiene en la
cuenta que respondió, para conservar su caché de prompts. Esto se aplica a la pestaña Code
de Claude Desktop, a Claude Code y a GPT en la app y la CLI de Codex.

### ¿Puedo usar Claude dentro de Codex?

Sí. `clauderipple codex on` añade ClaudeRipple como proveedor, y los modelos de Claude
aparecen con su propio nombre en la lista de modelos de la app y la CLI de Codex.
Responden a través de tu inicio de sesión de Claude Code o de una clave de API de
Anthropic. Consulta [App de Codex y Codex CLI](#app-de-codex-y-codex-cli).

### ¿Puede generar imágenes?

Sí, con una suscripción de ChatGPT y sin clave de API:
`clauderipple image "a red paper boat" -o boat.png --aspect square`. `--ref FILE` añade
una imagen de referencia y `--transparent`, un fondo transparente. Cada imagen tarda unos
30 segundos, y la suscripción elige la resolución y la calidad. A los subagentes que
genera ClaudeRipple se les indica esa misma llamada, así que también pueden crear
imágenes. Consulta [Claude Code](#claude-code-terminal-remote-control-subagentes).

### ¿GPT rinde peor dentro de Claude Code?

El prompt del sistema y las descripciones de herramientas de Claude Code están escritos
para Claude, así que otro modelo lee instrucciones pensadas para otro, y puede comportarse
de forma algo distinta que en su propio cliente. ClaudeRipple le dice a cada modelo su
propio nombre y esfuerzo, adapta los esquemas de herramientas que un proveedor rechazaría
y te permite añadir instrucciones por proveedor. Una configuración habitual es Claude
como modelo principal con GPT o DeepSeek como subagentes.

### ¿En qué se diferencia de CC Switch, opencodex o claude-code-router?

Consulta la [tabla comparativa](#una-herramienta-en-lugar-de-cuatro). En resumen:
ClaudeRipple llega a la pestaña Code de Claude **Desktop** mientras la app mantiene la
sesión iniciada en Claude, y muestra otros modelos en su selector con su nombre real.
CC Switch también llega a la app de escritorio, pero activando su modo gateway (3P).

### ¿Es gratis?

Sí. ClaudeRipple es de código abierto con licencia GPL-3.0. Solo pagas las suscripciones o
claves de API que ya usas.

## Una herramienta en lugar de cuatro

Hay herramientas similares que permiten que la CLI de Claude Code o Codex CLI usen otros
modelos, pero o bien no pueden llegar a la **app de escritorio** de Claude, o solo llegan
a través de su modo gateway (3P), y en cuanto cambias de modelo pierdes la parte de la
suscripción de Claude (chat de claude.ai, Remote Control, sesiones en la nube).
ClaudeRipple cubre la app de escritorio, la terminal y Codex desde una sola app de la
barra de menús, usa ambas suscripciones a la vez y mantiene intacto el harness de
Claude Code: tus skills, hooks, servidores MCP, `CLAUDE.md`, subagentes y conectores de
claude.ai siguen funcionando mientras otro modelo hace el trabajo de pensar.

| | ClaudeRipple | CC Switch (revisado el 2026-09-24) | opencodex / openclaude (revisado el 2026-09-16) | claude-code-router | Modo gateway (3P) de Claude Desktop |
|---|---|---|---|---|---|
| Pestaña Code de Claude **Desktop** **sin** modo gateway (3P) | ✅ | ❌ ² | ❌ ¹ | ❌ | ❌ por definición |
| Conserva el chat de claude.ai, Remote Control, las sesiones en la nube y los conectores | ✅ | ❌ | ❌ | ❌ | ❌ |
| Suscripciones de Claude y GPT a la vez | ✅ | ❌ un proveedor cada vez | ❌ todo o nada | ❌ | ❌ |
| Nombres reales de los modelos en el selector de Desktop | ✅ | ❌ nombres de rol `claude-*` ² | ❌ | ❌ | parcial |
| Varias cuentas de ChatGPT, con cambio cuando una se agota (Desktop y Codex) | ✅ | ❌ cambio manual ³ | ✅ | ❌ | ❌ |
| CLI `claude` en la terminal | ✅ | ✅ | ✅ | ✅ | ✅ |
| **App** de Codex y Codex CLI → Claude | ✅ | ✅ | ✅ | ❌ | ❌ |
| Caché de prompts en proveedores con traducción de protocolo | **94–99 %** medido | sin medir | sin medir | variable | no aplica |
| Subagentes identificados por su modelo real en el panel de tareas | ✅ | ❌ | ❌ | ❌ | ❌ |
| Interfaz gráfica de configuración, sin necesidad de terminal | ✅ | ✅ | ❌ | ❌ | ❌ |
| App de escritorio con su propio runtime | ✅ | ✅ | ❌ | ❌ | – |

¹ El README de opencodex mostraba Claude Desktop en una demo, pero no publicaba pasos de
configuración para ello, ni en el repositorio ni en su sitio de documentación (revisado el
2026-09-16). En ese momento, la única vía pública para llegar a la app de escritorio era el
ajuste oficial del gateway: la última columna.

² CC Switch llega a Claude Desktop escribiendo el perfil de terceros de la app
(`Claude-3p/claude_desktop_config.json`, `"inferenceProvider": "gateway"`), que es la
última columna. A través de su gateway local, el selector solo muestra los nombres de rol
`claude-sonnet-*`, `claude-opus-*` y `claude-haiku-*` ([su manual](https://github.com/farion1231/cc-switch/blob/main/docs/user-manual/en/2-providers/2.6-claude-desktop.md)).
CC Switch gestiona más herramientas de las que cubre esta tabla (Gemini CLI, OpenCode y
otras) y sincroniza los servidores MCP y las skills entre ellas.

³ Cada cuenta de ChatGPT está vinculada a su propia tarjeta de proveedor, y las tarjetas
oficiales de ChatGPT quedan fuera de la cola de failover (notas de la versión v3.20.0).

El propio ajuste de "inferencia de terceros" de la app de escritorio cambia toda la app a
otro modo: pierdes el chat de claude.ai, Remote Control y las sesiones en la nube. Las
herramientas que sustituyen `ANTHROPIC_BASE_URL` nunca llegan a la app de escritorio, y
las que sí llegan escriben ese mismo ajuste. ClaudeRipple, en cambio, es un
pequeño proxy HTTPS en el que solo confía el proceso de Claude Code: las solicitudes de
los modelos que asignas van a tu proveedor, y todo lo demás va a Anthropic byte a byte.

## Qué obtienes

- **Cualquier modelo en Claude Desktop y Claude Code.** GPT-6 Sol / Luna / Astra y
  GPT-5.6 Terra / Sol / Luna con tu suscripción ChatGPT Plus/Pro (los modelos nuevos
  aparecen el mismo día en que OpenAI los ofrece), Google Gemini, o DeepSeek, Kimi, GLM,
  MiniMax, Qwen, Grok, Mistral, Groq, Together, Fireworks, OpenRouter (más de 400
  modelos) y Ollama / LM Studio en local. Con su nombre real en el selector, o asignados
  a un nombre de Claude.
- **Claude en la app de Codex y en Codex CLI.** Un endpoint local compatible con OpenAI
  que Codex trata como un proveedor; los modelos de Claude aparecen en la propia lista de
  modelos de Codex. Usa tu inicio de sesión actual de Claude Code o una clave de API de
  Anthropic.
- **Gemini como agente de la pestaña Code.** La CLI oficial de Antigravity de Google, sin
  modificar, ejecuta con Gemini una sesión de la pestaña Code o un worker: una sola
  conversación de principio a fin, las propias tarjetas de Claude y workers en segundo
  plano. Consulta [las preguntas frecuentes](#y-gemini-con-una-cuenta-de-google).
- **Varias cuentas de Claude sin romper la caché de prompts.** Activa la rotación de
  cuentas en un proveedor nativo de Claude, añade suscripciones desde el panel y cada
  conversación se mantiene en la cuenta que respondió. Antes de que empiece la respuesta,
  un rechazo por cuota o por autenticación pasa ese turno a la siguiente cuenta. Esta ruta
  nativa de Claude Desktop/Code es independiente de la entrada traducida de Codex, que
  elige un inicio de sesión disponible y no rota cuentas.
- **Varias cuentas de ChatGPT.** Cada `clauderipple login` (o **+ Añadir cuenta de ChatGPT**
  en el panel) añade una. Cuando una cuenta alcanza su límite, la siguiente toma el relevo
  en la misma solicitud y la agotada descansa hasta que se restablece su ventana; una
  conversación se mantiene en la cuenta que respondió, para conservar su caché. Esto
  cubre la pestaña Code de Claude Desktop y los subagentes **y GPT en la app y la CLI de
  Codex**: Codex conserva su propio inicio de sesión y pasa a la siguiente cuenta sin
  cerrar sesión.
- **El harness completo de Claude Code, intacto.** Skills, hooks, MCP, `CLAUDE.md`,
  subagentes, modo plan, Remote Control en tu teléfono: no se desactiva nada.
- **Correcto por construcción.** Se conserva la caché de prompts (puntos de corte de caché de
  Anthropic y prefijos estables de OpenAI), se gestionan los hilos del lado del servidor
  de Claude Code, las llamadas a herramientas y las imágenes se transmiten en ambos
  sentidos, el esfuerzo de razonamiento se limita a los niveles que admite cada modelo y
  se eliminan los campos exclusivos de Anthropic para los proveedores compatibles.
- **Un registro de solicitudes de verdad.** Quién preguntó, qué modelo y qué cuenta
  respondieron, tokens de entrada / en caché / de salida, velocidad de salida, latencia y
  estado por solicitud, y el uso de cualquier periodo en todos los proveedores.
- **Conoce el estado de tus límites.** Las cuentas de Claude, ChatGPT, Gemini, OpenCode
  Go, MiniMax y Grok tienen cada una un indicador basado en los límites que informa su
  proveedor, con la hora de restablecimiento cuando se conoce. Cuando una ventana lleva el
  tiempo suficiente para juzgar su ritmo, la que va camino de llegar al 100 % antes de
  restablecerse lo avisa (en ámbar, y en rojo si lo alcanzará en menos de una hora). Las
  solicitudes a modelos con precio conocido se calculan a tarifas de API (las estimaciones
  se marcan con `≈`), para que veas cuánto valen tus suscripciones.
- **La caché, caliente mientras te ausentas.** Mantener caché envía pings a un chat inactivo
  para conservar su caché de prompts, chat por chat con la llama de la banda (por defecto en
  chats de más de 30k tokens, hasta dos horas después de la última respuesta), y al volver
  una tarjeta te dice qué conservó.
- **Cuentas bajo tu control.** Pon una cuenta en primer lugar, pausa otra, borra un periodo
  de espera, da varias claves de API a un proveedor o fija un worker a una cuenta concreta.
- **Rápido para GPT.** Dos interruptores envían las solicitudes GPT de la sesión principal o
  de los subagentes por el nivel rápido de Codex, y el registro marca cada solicitud FAST.
- **Se actualiza solo.** Si lo instalaste con el script o con npm, el router comprueba cada
  12 horas e instala una versión nueva tras 10 minutos sin actividad; la notificación abre
  los cambios. Se desactiva en la vista Acerca de del panel.
- **Etiquetas de subagentes.** El panel de tareas en segundo plano muestra
  `Terra·high · Review` en lugar de un genérico "Agent".
- **El mod ripple, encima del prompt.** Una banda muestra el esfuerzo de razonamiento, el
  contexto, el temporizador de caché y qué modelo respondió tu última solicitud, con su
  acierto de caché. Un pequeño modelo juez (Haiku 5.5 o Jev) lee cada prompt junto con los
  turnos recientes y fija el esfuerzo, de low a max, y si pides un nivel en el chat ("usa
  xhigh para esto"), se aplica a ese mensaje, dentro del límite de ahorro de suscripción si
  lo activaste. El trabajo delegado va a `ripple:auto` con un nivel de dificultad, y el
  orden de prioridad que configuras en el panel determina el worker de cada nivel: lo ligero a DeepSeek o GLM, lo
  difícil a GPT u Opus. Unas tarjetas avisan cuando la caché se ha enfriado, el contexto pesa
  demasiado o una ventana del plan pasa del 80 %. Pulsa el chip de contexto para ver qué lo
  llena; **Compactar** ordena primero y te deja elegir el modelo que escribe el resumen;
  **Traspaso** abre una sesión nueva con una nota para retomar. El panel **Agentes** sigue
  cada worker, comando en segundo plano y vigilancia. `Log` (o `/ripple-log`) abre el
  registro de solicitudes en un panel lateral. Donde la barra no se dibuja (una sesión
  remota por SSH, por ejemplo), `/ripple warm` activa o desactiva «Mantener caché» en ese
  chat y responde qué dejó, para este chat y para los nuevos. Un solo interruptor en la
  pantalla Clientes, o `clauderipple mod on`.
- **Imágenes con tu suscripción de ChatGPT.** `clauderipple image "<prompt>"`, con
  imágenes de referencia y fondos transparentes. A los subagentes se les explica cómo
  hacerlo, así que un worker de GPT o DeepSeek puede crear una imagen y verla sin una
  herramienta de imágenes.
- **Cierra el portátil y Claude sigue trabajando.** En macOS y Windows el portátil se
  mantiene despierto con la tapa cerrada mientras Claude trabaja (y 10 minutos después),
  así que una tarea que lanzaste desde el teléfono llega al final. Si el Wi-Fi se queda sin
  internet, pasa al punto de acceso de tu teléfono (iPhone o Android) y más tarde vuelve a
  un Wi-Fi conocido. Viene desactivado hasta que lo actives en la vista Portátil del panel;
  consulta [Tapa cerrada y el punto de acceso del
  teléfono](#tapa-cerrada-y-el-punto-de-acceso-del-teléfono).
- **Workers ligeros, si los quieres.** Un solo interruptor da a los subagentes generados
  solo las herramientas que usa un worker, en lugar de todos los servidores MCP y plugins
  de la sesión: la primera solicitud de un worker bajó de 33k a 9k tokens.
- **Hecho para quien no quiere usar la terminal.** Ajustes predefinidos de proveedores con
  prueba de conexión y descubrimiento de modelos en un clic, asignación de modelos con
  menús desplegables, guardado automático e interfaz en coreano e inglés. Una app de la
  barra de menús que trae su propio runtime y se configura sola en el primer arranque, sin
  permisos de administrador. Cuando algo falla, Estado indica el problema y su solución, y
  la pantalla de reparación funciona aunque el router esté caído.

<p align="center">
  <img src="docs/media/mapping.png" width="880" alt="Asignación de modelos: qué modelo responde por cada nombre de Claude, con esfuerzo de razonamiento por modelo">
</p>

## Ripple Remote: cualquier modelo, desde el teléfono, durante horas

Empieza un trabajo en la app de escritorio de Claude, cierra el portátil y sigue dando
órdenes desde el sofá. **Ripple Remote** es la app para el teléfono de ClaudeRipple: las mismas
sesiones, sea cual sea el modelo que las ejecute, en tu teléfono, y no te desconecta a los
30 minutos.

<p align="center">
  <img src="docs/media/remote/store/en-1.png" width="260" alt="Un remoto que no se corta: una sesión de GPT seguida durante 1 h 47 min">
  <img src="docs/media/remote/store/en-2.png" width="260" alt="GPT, DeepSeek y Gemini en un solo selector de modelos en el teléfono">
  <img src="docs/media/remote/store/en-3.png" width="260" alt="Aprueba desde el teléfono la solicitud de una sesión de DeepSeek">
</p>

- **Horas, no minutos.** La conexión se mantiene mientras tu computadora esté encendida.
  Sigue una refactorización de dos horas hasta el final y apruébala cuando te lo pida.
- **Cualquier modelo que enrutes.** GPT, DeepSeek, Gemini o Claude: todas las sesiones se
  ven y funcionan igual. Cambia el modelo y el esfuerzo de razonamiento del siguiente
  turno desde el teléfono.
- **Tus sesiones de la app de Claude, tal cual.** Las sesiones que empezaste en la pestaña
  Code de tu Mac continúan en el teléfono: la línea de tiempo en vivo, las llamadas a
  herramientas, los diffs, los subagentes y sus modelos, las aprobaciones de plan y las
  tarjetas de preguntas, las fotos y los archivos.
- **La barra de estado de tu Mac en el bolsillo.** El modelo que respondió, la caché y tus
  límites de uso, tal como los muestra la banda de ClaudeRipple en la Mac.
- **Se combina con las funciones del portátil.** Con la [tapa cerrada y el punto de
  acceso del teléfono](#tapa-cerrada-y-el-punto-de-acceso-del-teléfono) activados, el
  portátil sigue trabajando dentro de la mochila y se mantiene en línea cuando el Wi-Fi
  no lo está.
- **Responde a las sesiones de la app sin Remote Control.** Envía un mensaje, aprueba,
  limpia o interrumpe una sesión abierta en la app de Claude; su turno y cualquier artefacto
  que publique se ven en el teléfono.
- **Te avisa cuando tu computadora se desconecta.** Si entra en reposo o se queda sin
  conexión en mitad de una tarea, el teléfono recibe una notificación push, y otra cuando
  vuelve.
- **Privado desde el diseño.** Los mensajes, los archivos adjuntos y las notificaciones van
  cifrados de extremo a extremo; ni el relay ni el servicio de notificaciones pueden
  leerlos. Sin cuenta, sin anuncios, sin rastreo, gratis.

Instala ClaudeRipple en tu computadora, abre la vista **Teléfono** del panel y escanea el
código QR una vez. iPhone: [App Store](https://apps.apple.com/es/app/id6823063731). Android:
[Google Play](https://play.google.com/store/apps/details?id=com.clauderipple.remote&hl=es). Las sesiones de la app de Claude funcionan en
macOS y Windows; la app incluye una demo para probarla sin computadora.

## Hoja de ruta

Ya disponible de planes anteriores: indicadores de límites por cuenta, un aviso de ritmo antes
de que se agote una ventana, el coste a precios de API con historial de uso, la conmutación entre
cuentas ante fallos y el portátil despierto con la tapa cerrada.
El plan completo, con las issues que respaldan cada punto, está en [docs/ROADMAP.md](docs/ROADMAP.md) (en inglés). A continuación, en este orden:

1. **Ver en qué consumes tu cuota.** Por qué una petición no aprovechó la caché, de qué se compone cada petición, una previsión de cuándo agotarás tu cuota, con avisos, avisos de tarea terminada, una protección contra comandos peligrosos y descripciones de imágenes para modelos que no pueden leerlas.
2. **La configuración en un solo lugar.** Una página para plugins, servidores MCP, skills y hooks, con los tokens que cuesta realmente cada uno; paquetes populares en un clic; un único archivo de reglas para Claude y Codex.
3. **Memoria.** Cada sesión resumida a diario en decisiones, registros y pendientes, y solo lo que importa recuperado al iniciar una sesión, al preguntar sobre ello o justo antes de editar un archivo.
4. **Cuentas gestionadas automáticamente.** Usar primero la cuenta cuyo límite semanal se reinicia antes; retener una petición cuando todas las cuentas están agotadas y enviarla cuando una se reinicie; importar cuentas desde otras herramientas.
5. **Ahorrar tokens, midiendo con honestidad.** Primero un medidor de coste antes y después; después, ahorros en el router que no rompan la caché.

Las ideas y los votos son bienvenidos en las [issues](https://github.com/PBJ-2/clauderipple/issues).

## Instalación

**macOS**

```sh
curl -fsSL https://raw.githubusercontent.com/PBJ-2/clauderipple/main/scripts/install.sh | sh
```

**Windows** (PowerShell)

```powershell
irm https://raw.githubusercontent.com/PBJ-2/clauderipple/main/scripts/install.ps1 | iex
```

**Linux** (una sesión de escritorio con systemd)

```sh
curl -fsSL https://raw.githubusercontent.com/PBJ-2/clauderipple/main/scripts/install.sh | sh
```

El router se ejecuta como servicio de systemd por usuario: `systemctl --user status clauderipple`,
y `journalctl --user -u clauderipple` para ver lo que ha registrado. El modo selector confía en
la CA local a través de la base de datos NSS que lee Chromium (`~/.pki/nssdb`, solo para tu
usuario, sin sudo), para lo que hace falta `certutil`: ejecuta `sudo apt install libnss3-tools`
(Fedora: `sudo dnf install nss-tools`) antes de `clauderipple picker on`.

Esos son todos los requisitos previos. El script usa el Node 24+ que ya tengas y, si no
tienes ninguno, descarga la compilación oficial en `~/.clauderipple/runtime` y la verifica
con la suma de comprobación que publica nodejs.org. Después configura ClaudeRipple: un
certificado local, dos líneas en `~/.claude/settings.json` y un router en segundo plano
que se inicia con tu equipo. Sin permisos de administrador y sin contraseña.

Si ya tienes Node instalado, puedes saltarte el script:

```sh
npm install -g clauderipple
clauderipple install
```

En Windows, la política de ejecución predeterminada de PowerShell rechaza el `clauderipple.ps1` que
crea npm, así que ahí ejecuta `clauderipple.cmd install` (o usa el Símbolo del sistema). `install`
borra ese archivo y desde entonces basta con `clauderipple` también en PowerShell. El script de
instalación nunca lo deja.

Luego abre el panel y añade un proveedor:

```sh
clauderipple ui
```

**Proveedores** → añade ChatGPT o pega una clave de API → **Asignación de modelos**.

**La app de la barra de menús / bandeja** muestra el estado del router, abre el panel con un
clic y ofrece una pantalla de reparación que funciona aunque el router esté caído:

```sh
clauderipple tray
```

En macOS y Windows el script de instalación la añade por defecto. Funciona con Electron, unos
270 MB que se descargan una sola vez; define `CLAUDERIPPLE_NO_TRAY=1` antes del comando de
instalación para omitirla. En Linux, o tras instalar solo con npm, `clauderipple tray --install`
la añade. Todo lo demás funciona sin ella.

**Actualización.** Una instalación hecha con el script o con npm se actualiza sola: comprueba
10 minutos después de arrancar y cada 12 horas, e instala cuando no ha habido nada en curso
durante 10 minutos (se desactiva en la vista Acerca de del panel). Para actualizar ya, usa
**Buscar actualizaciones…** en la bandeja, o bien:

```sh
clauderipple update
```

Actualiza de la misma forma en que instalaste (otra vez con el script de instalación, o con
npm) y reinicia el router con la nueva versión. El Electron de la bandeja se conserva entre
actualizaciones.

Opcional, para ver los nombres reales en el selector de Desktop:
**Clientes → Claude Desktop → Selector de modelos → Activar el selector**, y después cierra
Claude Desktop por completo y vuelve a abrirlo. Para confiar en el certificado local solo
para tu usuario, macOS te pide tu contraseña de inicio de sesión y
Windows muestra un cuadro de confirmación con la huella digital; Linux lo añade a tu base de
datos NSS sin preguntar. ClaudeRipple nunca ve ninguna contraseña, y ninguna plataforma
necesita permisos de administrador.

> **Cerrar la ventana de Claude Desktop no basta.** La app sigue en ejecución y, al volver
> a abrirla, se reutiliza sin leer el nuevo ajuste. Sal de ella por completo (macOS: ⌘Q;
> Windows: el icono de la bandeja o el Administrador de tareas; Linux: Ctrl+Q o el icono de
> la bandeja, hasta que `pgrep -f claude-desktop` no imprima nada) o el selector no cambiará,
> sin ningún aviso.

<details>
<summary>Desde el código fuente (Node 24)</summary>

```bash
git clone https://github.com/PBJ-2/clauderipple && cd clauderipple && npm install
node packages/cli/src/index.ts install   # certs, settings.json env, supervisor (launchd / Task Scheduler), end-to-end probe
node packages/cli/src/index.ts ui        # open the local GUI in your browser
```

`uninstall` lo revierte todo y restaura `~/.claude/settings.json` desde una copia de seguridad.
Otros comandos: `status`, `start`, `stop`, `restart`, `logs -f`, `login`, `logout`,
`claude-login`, `claude-logout`, `picker on|off`, `agent-title on|off`, `mod on|off`,
`codex on|off`, `update`, `image "<prompt>"`.
</details>

## Clientes

### Claude Desktop

Funciona nada más instalarlo. Asigna modelos en **Asignación de modelos** (se guarda
automáticamente) o activa el **modo selector** para ver los modelos de los proveedores por
su nombre en el propio selector de la app. El esfuerzo elegido en la app se transmite; los
niveles no admitidos se ajustan al más cercano.

### Claude Code (terminal, Remote Control, subagentes)

El mismo router, la misma asignación. `/model gpt-5.6-terra` lista los modelos que añadiste.
Los subagentes siguen el enrutamiento; un marcador `[[gpt: sol@xhigh]]` en el prompt de un
subagente sustituye el modelo para esa llamada, y el panel de tareas muestra el nombre real
del modelo.

**No tienes que construir un harness de agentes para esto.** Asigna un modelo redirigido al
slot de subagentes y todos los subagentes se ejecutarán en él, sin archivo de agente ni
nada más:

```jsonc
// Settings → CLI models, or "cli": { "models": { … } } in the config
{ "subagent": "gpt-5.6-terra" }   // → CLAUDE_CODE_SUBAGENT_MODEL
```

**Cada modelo que marques es también un subagente con nombre.** El router escribe
`~/.claude/agents/<name>.md` para cada modelo que ofrece exactamente un proveedor
(`gpt-5.6-terra` → `gpt-5-6-terra`, `deepseek-v4.1-flash` → `deepseek-v4-1-flash`),
así que para "que lo haga DeepSeek" basta con marcar el modelo: la herramienta Agent
lo lista, `subagent_type: "deepseek-v4-1-flash"` lo ejecuta y el panel de tareas
muestra su nombre. Desmarca el modelo y su archivo desaparece. El router solo toca
los archivos que escribió él (registrados en `generated-agents.json`); un archivo de
agente que hayas escrito tú con el mismo nombre tiene prioridad y no se toca, así que
unas instrucciones personalizadas siguen siendo simplemente el archivo de agente de
Claude Code, con un `model:` que el router conozca:

```markdown
---
name: reviewer
description: Independent review on GPT-5.6 Sol.
model: gpt-5.6-sol@medium
---
You are the reviewer for this session. Verify the change yourself and report
the conclusion only.
```

El esfuerzo por llamada va en la **primera línea** del prompt del subagente:
`[[ripple: gpt-5-6-terra@high]]`; ahí sirve cualquier nombre de agente o ID de modelo. Un
marcador en cualquier otro lugar es texto normal y se ignora (un resumen de compactación
que cite uno no debe redirigir la sesión). Un modelo que el router no sabe ubicar se
rechaza indicando su nombre (`400 ClaudeRipple: no provider declares "…"`) en lugar de
enviarse para que falle en algún sitio donde el error se entienda peor; los modelos
nativos de Claude siempre pasan. Configura `"cli": { "agentFiles": false }` para
desactivar la generación.

Por defecto, un worker generado hereda todas las herramientas de la sesión, así que cada
servidor MCP y cada plugin acompañan cada solicitud del worker. `"cli": {
"limitWorkerTools": true }` (o **Herramientas de los workers** en el panel) le da solo
las herramientas de lectura, edición, ejecución, búsqueda y skills, lo que redujo la
primera solicitud de un worker de unos 33k a 9k tokens. Un worker así no tiene
herramientas de navegador ni de simulador. Un worker que las necesite debe ir en un
archivo de agente propio, que nunca se toca.

Con un proveedor de ChatGPT configurado, las imágenes salen de la misma suscripción:

```bash
clauderipple image "a red paper boat, flat illustration" -o boat.png --aspect square
```

`--transparent`, `--format png|jpeg|webp` y `--ref FILE` (una imagen de referencia; se
puede repetir) son opcionales. Cada imagen tarda unos 30 segundos. El backend de la
suscripción elige por sí mismo la resolución y la calidad, así que la forma se pide con
palabras (`--aspect`). El comando es un cliente de `POST /api/image` en el puerto de
administración, que responde con los bytes de la imagen. A los workers generados se les
indica la forma `curl` de esa llamada, así que un worker que solo tenga Bash puede crear
una imagen y volver a leerla.

Claude Code ejecuta `WebSearch` como una solicitud aparte a un modelo pequeño. Para que
una configuración redirigida a ChatGPT no gaste cuota de Anthropic en esa solicitud,
elige el mismo proveedor de ChatGPT como backend de búsqueda en `config.json`:

```jsonc
{ "webSearch": { "provider": "chatgpt", "model": "gpt-5.6-terra" } }
```

Es opcional. Sin el ajuste `webSearch`, la ruta de búsqueda actual de Claude Code no
cambia.

Si un slot se redirige a un proveedor que no puede ejecutar herramientas de servidor
(por ejemplo, uno `openai-compatible`) y no hay un backend de búsqueda, sus búsquedas
se rechazan en lugar de responderse con resultados inventados. Para que solo esas
búsquedas vayan a Anthropic y el resto de solicitudes del slot sigan redirigidas, usa:

```jsonc
{ "webSearch": "native" }
```

La búsqueda se envía sin cambios, con su id de modelo Claude original, con el inicio de
sesión de la propia app. Una búsqueda cuyo id de modelo no empiece por `claude-` se
sigue rechazando. `webSearch` admite un objeto de backend o `"native"`, no ambos.

### App de Codex y Codex CLI

```bash
clauderipple codex on     # adds a "clauderipple" provider to ~/.codex/config.toml (backup first)
codex --profile clauderipple -m claude-sonnet-5
```

`codex on` también apunta el proveedor OpenAI integrado de Codex a ClaudeRipple (`openai_base_url`).
Codex conserva su inicio de sesión de ChatGPT; sus solicitudes GPT siguen llegando a ChatGPT sin
cambios, salvo que la cuenta se elige entre las añadidas a ClaudeRipple, así que, con varias
añadidas, Codex también pasa de una cuenta agotada a la siguiente. Si no hay ninguna añadida, o
todas están en su límite, se usa el inicio de sesión propio de Codex. Un `openai_base_url` que
hayas configurado tú no se toca. `clauderipple codex off` lo deshace.

Los modelos de Claude aparecen con su nombre en la lista de modelos de Codex (ClaudeRipple
escribe un catálogo de modelos junto al de Codex). Se accede a Claude mediante tu inicio de
sesión de Claude Code (detectado en la sesión de Desktop en ejecución, en el inicio de sesión
de la terminal o en un inicio de sesión propio de ClaudeRipple:
**Proveedores → Claude (Anthropic) → + Añadir cuenta de Claude** abre el navegador, sin
necesidad de terminal; equivale a
`clauderipple claude-login`) o mediante una clave de API de Anthropic. Reutilizar el inicio
de sesión de una suscripción está sujeto a los términos de Anthropic. Cualquier proveedor
compatible con Anthropic que hayas configurado está disponible de la misma forma.

<p align="center">
  <img src="docs/media/add-provider.png" width="880" alt="Añadir proveedor: suscripción de ChatGPT, ajustes predefinidos, proveedores compatibles con OpenAI">
</p>

## Tapa cerrada y el punto de acceso del teléfono

Para las sesiones que llevas desde el teléfono (Remote Control, Ripple Remote): el portátil
sigue trabajando dentro de una mochila. Abre la vista **Portátil** del panel.

**Seguir despierto con la tapa cerrada.** Hay tres modos: *No*; *Mientras trabaja* —
despierto mientras corre una llamada al modelo y durante 10 minutos después de la última;
*Siempre* — hasta que lo apagues o llegue una hora que fijes. Deja de mantenerse despierto
por sí solo cuando la batería baja del 20 % o (en macOS) el Mac avisa de un problema térmico,
y entonces pone en reposo un portátil con la tapa cerrada. Mientras está despierto, no lo
lleves mucho tiempo en una mochila cerrada.

- macOS: pulsa **Configurar** una vez. El propio cuadro de contraseña de macOS instala una
  regla de sudoers para exactamente los comandos que se usan (`pmset disablesleep`,
  `pmset sleepnow`, conectarse al punto de acceso que indicas); ClaudeRipple nunca ve la
  contraseña. `clauderipple awake setup --remove` la quita. Si Insomnia está instalado, la
  configuración lo elimina (hace el mismo trabajo).
- Windows: no hacen falta permisos de administrador. Un proceso hijo del router mantiene
  `SetThreadExecutionState`, y la acción de la tapa se pone en «no hacer nada» solo mientras
  lo mantiene; tus propios ajustes de energía vuelven después, también si el router muere.

**Wi-Fi sin internet → punto de acceso del teléfono.** Comprueba internet a través de la
interfaz Wi-Fi (un router con el enlace caído o un portal cautivo sigue pareciendo
«conectado» al sistema) y se une al punto de acceso que indicas cuando fallan 3 de 5
intentos. En el punto de acceso prueba la vuelta a los 5, 10, 20, 30, 40, 50 y 60 minutos de
llegar, y luego cada 10 minutos: sale del punto de acceso para que el sistema se una al mejor
Wi-Fi conocido que haya en el alcance, y se queda solo si ese Wi-Fi tiene internet. Una
llamada al modelo que empieza durante el cambio espera un momento en lugar de fallar.

- Conéctate una vez a mano al punto de acceso del teléfono desde el portátil, para que el
  sistema guarde su contraseña.
- iPhone: mantén activado Ajustes › Punto de acceso personal ›
  «Permitir a otros conectarse». En un Mac, la misma cuenta de Apple y el Bluetooth
  activado ayudan a encontrar el teléfono.
- Android: un punto de acceso inactivo se apaga solo al cabo de un rato; vuelve a encenderlo
  si no aparece.
- Linux: aún no es compatible.

## Proveedores

| Proveedor | Tipo | Autenticación | Lista de modelos | Notas |
|---|---|---|---|---|
| Suscripción de ChatGPT | Backend de Codex | varios inicios de sesión, con cambio cuando uno se agota (también reutiliza el de Codex) | leída de tu suscripción (GPT-6 Sol, Luna, Astra, GPT-5.6 …) | esfuerzo low…max (Luna: ultra), caché de prompts 94–99 % |
| Google Gemini | API de Gemini | clave de API de AI Studio o inicio de sesión con cuenta de Google (Antigravity, consulta las preguntas frecuentes) | descubierta | traducido (Messages ⇄ generateContent), las firmas de pensamiento se conservan entre turnos |
| Agente de Antigravity | Antigravity CLI oficial (`agy acp`), sin modificar | el propio inicio de sesión de `agy` | `agy models`: Gemini y los modelos de Claude de Antigravity, cada uno como `agy-<id>` | sesiones principales y workers, desactivado por defecto; el trabajo lo hace el propio agente de Antigravity — consulta las preguntas frecuentes y [§4d-iii](docs/ARCHITECTURE.md#4d-iii-the-antigravity-agent-implemented-2026-12-09-the-agy--p-delegate-of-2026-12-07-before-it) |
| Suscripción de Grok | proxy de chat de la CLI de Grok | el inicio de sesión de la CLI de Grok (`grok login`), renovado por la CLI | leída de tu suscripción (Grok 4.7, 4.7 Fast, 4.6, 4.5) | traducido (Chat Completions), esfuerzo low…xhigh; canal propio de la CLI, no una API publicada ([§4e](docs/ARCHITECTURE.md#4e-grok-providers-implemented-2026-10-08)) |
| OpenRouter | Compatible con Anthropic | clave de API | más de 400, descubierta | compatibilidad de esfuerzo por modelo leída de la API |
| DeepSeek, Kimi, Z.ai GLM, MiniMax, Qwen (intl / cn) | Compatible con Anthropic | clave de API | predefinida | verificado con la documentación del proveedor |
| OpenCode Go, OpenCode Zen | Compatible con OpenAI (protocolo de Anthropic para algunos modelos; protocolo de Google en Go) | clave de API | predefinida | se muestran la cuota de la suscripción de Go y los precios por modelo |
| xAI Grok, Mistral, Groq, Together, Fireworks | Compatible con OpenAI | clave de API | descubierta | traducido (Chat Completions / Responses) |
| Ollama, LM Studio | Compatible con OpenAI, local | ninguna | descubierta | |
| Anthropic | nativo | inicio(s) de sesión de Claude o clave de API | modelos de Claude | rotación opcional de cuentas con afinidad por conversación para Claude Desktop/Code; Codex elige un inicio de sesión |
| Cualquier otro | personalizado | a tu elección | descubierta | cualquier endpoint compatible con Anthropic u OpenAI |

Se eliminan de las solicitudes a proveedores compatibles los campos exclusivos de Anthropic
(hilos del lado del servidor, herramientas diferidas, gestión del contexto, vinculaciones de
pensamiento) y el esfuerzo se limita a los niveles que admite cada modelo, para que los
proveedores no rechacen con un error 400 el formato de las solicitudes de Claude Code.

## Cómo funciona

```
Claude Desktop / claude CLI ──HTTPS_PROXY──▶ ClaudeRipple ──▶ api.anthropic.com   (unchanged)
                                               │
                        mapped model ──────────┼──▶ chatgpt.com/backend-api (Responses ⇄ Messages)
                                               ├──▶ Anthropic-compatible vendors (+ compat layer)
                                               ├──▶ OpenAI-compatible vendors (Messages ⇄ Chat/Responses)
                                               └──▶ Google Gemini (Messages ⇄ generateContent)
Codex app / CLI ──/v1/responses──▶ ClaudeRipple ingress ──▶ Claude (your login or API key) / vendors
```

- La CLI de Claude Code lee `HTTPS_PROXY` y `NODE_EXTRA_CA_CERTS` de
  `~/.claude/settings.json` (la vía de proxy corporativo que documenta Anthropic). Solo ese
  proceso confía en la CA local de ClaudeRipple; el llavero del sistema operativo no se toca
  salvo que actives el modo selector.
- El modo selector enruta a través del proxy el propio tráfico de claude.ai de la app y
  añade tus modelos a la lista del selector que la app obtiene al arrancar. Se vuelve a
  desactivar con un clic.
- Al reiniciarse, el router deja terminar las llamadas en curso; ante fallos repetidos del
  upstream se cierra solo para que launchd lo reinicie; rota los registros y nunca descarta una
  solicitud en silencio.

Detalles con fuentes: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Privacidad

Todo se ejecuta en 127.0.0.1. Las claves de API se guardan en `~/.clauderipple/config.json`
y las autorizaciones OAuth de Claude añadidas, en `~/.clauderipple/claude-accounts.json`
(ambos con permisos 0600). Las API de administración y los registros no exponen ni tokens ni
ID de cuentas upstream. Los únicos destinos de red son los proveedores que configures. No hay
telemetría.

## Estado: alfa

El autor lo usa a diario, pero es un proyecto joven. Cuenta con algunas asperezas:

- **La compatibilidad con Windows es nueva (2026-09-14).** La instalación, la configuración,
  el router, el inicio de sesión, el selector y una llamada real a GPT están verificados en
  hardware x64; la recuperación tras fallos, en arm64. La ventana todavía tiene la barra de
  título estándar de Windows.
- **La compatibilidad con Linux es nueva (2026-09-24)**, aportada con mediciones en Ubuntu
  24.04 x64 (instalación, una solicitud de la pestaña Code, reinicio en mitad del streaming,
  modo selector, desinstalación). Requiere una sesión de usuario de systemd; otras
  distribuciones y arm64 no se han probado.
- ChatGPT, OpenRouter y Claude en Codex están verificados con cuentas reales; los demás
  ajustes predefinidos siguen la documentación oficial de los proveedores.
- Un modelo añadido al selector se puede usar a partir de la siguiente sesión.
- Claude Code y Codex cambian a menudo sus protocolos de comunicación; una actualización del
  cliente puede romper una traducción hasta que ClaudeRipple se ponga al día. Se agradecen
  los informes de errores y los registros.

## Comunidad

Las preguntas y los informes de errores están en Discord: [https://discord.gg/R8ZgGSNHjw](https://discord.gg/R8ZgGSNHjw).

## Patrocinadores

ClaudeRipple es gratuito y tiene licencia GPL, sin plan de pago y sin telemetría. Desde septiembre
de 2026 ha publicado más de 70 versiones para seguir el ritmo de los nuevos modelos y de cada
actualización de Claude Code y Codex, y funciona sobre infraestructura de pago, como el relay de
Ripple Remote. Si te ahorra una suscripción o una tarde de configuración,
**[patrocínalo en GitHub](https://github.com/sponsors/PBJ-2)**, desde $3 al mes o con un pago único.
Quienes aportan $10 al mes o más aparecen aquí.

<!-- Supporter and Backer tier sponsors: add each name here (Backers with a link). -->
_Todavía no hay patrocinadores. El tuyo podría ser el primero._

## Sin afiliación

ClaudeRipple es un proyecto independiente de código abierto. No está afiliado a Anthropic ni
a OpenAI, ni cuenta con su respaldo ni con su patrocinio. Claude y Claude Code son marcas
comerciales de Anthropic, PBC. ChatGPT y Codex son marcas comerciales de OpenAI.

## Licencia

Copyright (c) 2026 pbj. GPL-3.0: consulta [LICENSE](LICENSE). Úsalo libremente; si distribuyes
una versión modificada, incluye su código fuente con la misma licencia.
