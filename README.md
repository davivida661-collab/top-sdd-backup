<p align="center"><img src="assets/icon.png" width="128" alt="Logo do TOP-SDD"></p>

<h1 align="center">TOP-SDD ∞</h1>

<p align="center"><b>Transforme o Telegram em um HD gigante no Windows.</b><br>
Uma letra de unidade no Explorador de Arquivos, com tudo guardado em canais privados da sua própria conta do Telegram.</p>

<p align="center">
  <img src="https://img.shields.io/badge/vers%C3%A3o-1.0.0-22E1FF?style=for-the-badge" alt="Versão 1.0.0">
  <img src="https://img.shields.io/badge/capacidade_mostrada-1_EB-3DFF9A?style=for-the-badge" alt="Capacidade mostrada de 1 EB">
  <img src="https://img.shields.io/badge/Windows-10%20%7C%2011-2B2B2B?style=for-the-badge&logo=windows" alt="Windows 10 e 11">
  <img src="https://img.shields.io/badge/idioma-pt--BR-FFD34D?style=for-the-badge" alt="Português do Brasil">
</p>

> [!WARNING]
> ### Versão em testes: não use como único backup
> O TOP-SDD é baseado no Xerife TeleDisco e continua em evolução. Teste primeiro com cópias. O Telegram não é um serviço de backup e pode aplicar limites, esperas e regras próprias: **"infinito" significa sem um teto artificial do programa, não uma garantia do Telegram.** Mantenha cópia do que é insubstituível em outro lugar.

## O que mudou no TOP-SDD

O projeto foi renomeado de **xerife-teledisco** para **top-sdd**, mantendo compatibilidade: o canal privado antigo é encontrado e renomeado para **TOP-SDD**, o índice antigo é lido e login/configuração locais são migrados.

- **Capacidade mostrada 1024x maior:** de 1 PB para **1 EB**.
- **Arquivos sem limite prático de tamanho total:** partes de 1,9 GB, ou **3,9 GB no Telegram Premium** (opcional).
- **Lixeira recuperável:** apagar move para `TOP-SDD Lixeira`; apagar dentro dela é definitivo.
- **Versões infinitas:** substituir um arquivo guarda a versão anterior em `TOP-SDD Versões`.
- **Biblioteca ∞:** busca em tudo (sem acento, vários termos), filtros, favoritos, categorias, maiores, duplicados, saúde do índice e catálogo CSV/JSON.
- **Pastas inteligentes:** `TOP-SDD Inteligente` com categorias, Favoritos, Recentes e Maiores, apontando para as mesmas mensagens, sem espaço extra.
- **Velocidade configurável:** Equilibrado, Turbo e Máximo.
- **Limites ampliados:** cache de envio até 100.000 GB, prévias até 1 TB, sincronização de 1 minuto a 1 vez por semana e filas maiores.
- **Dados mais seguros:** índice com `.bak`, snapshots locais das últimas 50 revisões, backup no canal e verificação de integridade.
- **Transferências com velocidade e tempo estimado.**

## Recursos mantidos

Login por QR Code/telefone com 2FA e login salvo; unidade no Explorador; envio direto sem encher o C: ou com cache; criptografia opcional AES-256; pastas da raiz viram canais privados; sincronização de conversas sem reenviar; vários computadores com mesclagem do índice; ícones/miniaturas rápidos; bandeja e registro.

## Como funciona

```text
Explorador do Windows ──► unidade TOP-SDD (WinFsp + rclone)
                              │ WebDAV em 127.0.0.1 (porta aleatória + token)
                              ▼
                     servidor local (src/webdav.js)
                       │ índice: pastas/arquivos → mensagens
                       ▼
                     Telegram — canal privado "TOP-SDD" + canais das pastas
```

Cada arquivo vira uma ou mais mensagens em canais privados da sua conta. Mover, renomear e copiar só mexe no índice. O índice fica localmente (com `.bak` e snapshots) e fixado no canal. Por compatibilidade, o arquivo de índice no canal mantém o nome interno antigo (`teledisco-indice.json`) e as marcas antigas são reconhecidas.

## Download

Quando houver Release, os arquivos serão `TOP-SDD-Instalador.exe` e `TOP-SDD-Portatil.exe` (dados em `TOP-SDD-dados` ao lado do .exe). Requisitos: Windows 10/11 64 bits, conta do Telegram e WinFsp para o modo completo. Sem WinFsp, o modo nativo limita arquivos a 50 MB.

## Compilar

Node.js 20+ e Windows para a unidade real.

```powershell
git clone https://github.com/davivida661-collab/top-sdd.git
cd top-sdd
npm install
node build/definir-chave.js <api_id> <api_hash>
```

Registre seu próprio app em [my.telegram.org](https://my.telegram.org); não use chaves de apps oficiais.

**Compilar pelo GitHub Actions:** cada push na `main` (ou **Actions → Compilar TOP-SDD (Windows) → Run workflow**) baixa rclone/WinFsp oficiais, roda os testes e gera instalador + portátil no artifact **TOP-SDD-windows**. Para o .exe já sair com a chave do Telegram embutida, cadastre os secrets `TOP_SDD_API_ID` e `TOP_SDD_API_HASH` em **Settings → Secrets and variables → Actions**; sem eles o .exe compila, mas o login pede a chave.

**Compilar no PC:** coloque `vendor/rclone.exe` e `vendor/winfsp.msi`. Depois: `rodar.bat`, `npm run test:unit`, `npm test` (inclui testes de Windows/WinFsp) e `build.bat`.

## Estrutura

| Arquivo | O que é |
|---|---|
| `main.js`, `preload.js` | Electron, bandeja, migração e ponte segura |
| `renderer/` | interface em português |
| `src/engine.js` | login, índice, servidor, montagem, sincronização e biblioteca |
| `src/telegram.js` | Telegram via GramJS/MTProto e perfis de velocidade |
| `src/webdav.js` | unidade WebDAV, 1 EB, lixeira e versões |
| `src/index-store.js` | índice, pastas internas, estatísticas e `.bak` |
| `src/biblioteca.js` | busca, favoritos, pastas inteligentes, saúde e catálogo |
| `src/sync.js`, `src/pastas.js` | conversas sincronizadas e pastas = canais |
| `src/previas.js`, `src/miniaturas.js` | prévias e ícones/miniaturas |
| `src/cifra.js` | criptografia opcional AES-256 |

Regra importante: nunca use `fs.*Sync` em letras de unidade no processo principal; ele serve a unidade e pode travar. Use `fs.promises`.

## Segurança e créditos

Cada pessoa usa a própria conta, sem servidor do TOP-SDD no meio e sem telemetria. Segredos ficam cifrados pelo Windows quando possível. Criptografia de arquivos é opcional; sem a senha, arquivos cifrados não são recuperáveis. Respeite os termos do Telegram.

O **TOP-SDD** é baseado no **Xerife TeleDisco**, criado por **Xerife Tech** ([youtube.com/@xerifetech](https://www.youtube.com/@xerifetech)). Veja [LICENCA.txt](LICENCA.txt). Usa Electron, GramJS, rclone e WinFsp. Não é afiliado ao Telegram.
