# Roadmap de upgrades

Base de comparação: versão 6.2.2, commit `e32d398`. Desenvolvimento no clone isolado, sem instalação na produção.

## Fase 0 — referência de desempenho

O script `bun run scripts/benchmark-response-state.ts` executa três processos isolados com 1, 3 ou 5 cadeias intercaladas, cada uma com 40 turnos e entradas de 4.096 caracteres. Cada execução usa um diretório temporário vazio. O tempo inclui expansão e registro do histórico; o tamanho em disco é medido após o fechamento do armazenamento. Não há navegação, rede, ferramentas reais ou agentes neste benchmark.

Resultados no Windows com Bun 1.4.0 em 17/12/2026 (uma execução de referência e uma execução após a otimização):

| Cadeias | Disco JSON (bytes) | Disco SQLite (bytes) | Redução | p95 JSON / SQLite (ms) | CPU JSON / SQLite (ms) | Fechamento JSON / SQLite (ms) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 3.425.044 | 262.144 | 92,3% | 0,58 / 2,21 | 15 / 63 | 17,34 / 6,82 |
| 3 | 10.275.084 | 679.936 | 93,4% | 0,51 / 1,83 | 62 / 94 | 44,40 / 8,16 |
| 5 | 17.125.124 | 1.110.016 | 93,5% | 0,31 / 2,23 | 125 / 249 | 66,02 / 6,09 |

O tempo total foi 26/71, 70/118 e 102/208 ms, respectivamente (JSON/SQLite). O aumento de RSS amostrado durante os turnos foi 6,60/17,54, 18,10/23,91 e 24,01/27,75 MB. O banco evita a duplicação de prefixos em disco e torna a persistência incremental, com custo de CPU e latência maiores neste ensaio. A versão anterior adiava a gravação do snapshot; as medições não devem ser interpretadas como uma melhora geral de velocidade ou de memória do aplicativo.

## Fase 1 — persistência incremental

- Estado das respostas armazenado em `responses-state.sqlite`, no diretório retornado por `getConfigDir()`.
- Cada item serializado tem um conteúdo identificado por SHA-256. Nós de histórico compartilham prefixos e os próprios conteúdos, inclusive anexos repetidos. As transações preservam ancestrais de ramificações ainda válidas.
- O cache de continuação é gravado em cada turno elegível. WAL com `synchronous=NORMAL` preserva as transações confirmadas durante reinícios comuns do processo, embora não ofereça garantia de durabilidade da última transação após falha de energia.
- A primeira abertura importa o snapshot JSON v1 compatível. O arquivo original permanece intacto. Um snapshot inválido não impede novas gravações; a importação pode ser tentada novamente após corrigir o arquivo.
- `store:false`, `force`, estados terminais e a proveniência privada do prefixo continuam com o contrato existente. Um ID de continuação ausente continua causando o erro explícito do servidor, em vez de enviar um contexto parcial.
- A otimização de escrita reutiliza o prefixo somente quando seu ID, cabeça, prazo e conteúdo continuam válidos; caso contrário, reconstrói o histórico completo.

Configuração opcional por ambiente:

| Variável | Padrão | Significado |
| --- | ---: | --- |
| `CODEX_CHATGPT_WEB_RESPONSE_TTL_MS` | 3.600.000 | Validade do ID de resposta em milissegundos |
| `CODEX_CHATGPT_WEB_RESPONSE_MAX_COUNT` | 1.000 | Máximo de IDs retidos |
| `CODEX_CHATGPT_WEB_RESPONSE_MAX_BYTES` | 67.108.864 | Orçamento lógico de conteúdos únicos em bytes |

A retenção remove os IDs mais antigos, preserva os prefixos de históricos vivos e conserva o último histórico mesmo quando ele ultrapassa sozinho o orçamento. O limite de bytes não representa um limite físico do arquivo SQLite: índices, WAL, metadados e páginas livres reutilizáveis podem ocupar espaço adicional. A expiração é conferida na leitura e a remoção física de registros ocorre nas gravações ou ao abrir o banco. Não há migração reversa automática; manter o JSON legado não recupera os turnos criados depois da atualização em uma versão anterior.

## Validação da Fase 1

- Typecheck e testes específicos reexecutados após os dois últimos testes: 10 aprovados, 0 falhas, 42 asserções.
- Integração focada anterior: 117 de 117 testes aprovados.
- Suíte principal anterior aos dois últimos testes: 1.169 aprovados, 128 ignorados, 2 falhas em 91 arquivos. Ambas apresentaram EPERM ao criar links simbólicos em `tests/codex-integration.test.ts`.
- Launcher: 441 aprovados, 4 ignorados, 3 falhas. Duas apresentaram EPERM ao criar links simbólicos em `launcher/tests/runtime-host.test.cjs`; a outra encontrou restrição da política de execução do PowerShell no teste do instalador Windows.
- A equivalência com a versão-base para todas as falhas ambientais ainda não foi verificada de forma independente. Nenhuma dessas falhas foi uma asserção do armazenamento SQLite. A validação multiplataforma continua pendente.

## Fase 2 — recuperação de sessões e identidade de ferramentas (experimental)

O journal SQLite registra a identidade da execução antes de iniciar o navegador, os IDs de chamadas antes de expô-las ao Codex e o recebimento dos resultados canônicos antes de entregá-los ao broker. Usa WAL com `synchronous=FULL`. Após perda da sessão em memória, uma rodada terminal retida pode ser reproduzida somente para a mesma identidade, entrada e opções, sem nova submissão ao navegador. Rodadas com invocações não são reproduzidas a partir do banco. Uma execução interrompida ou com resultados incertos exige reconciliação explícita; a retentativa automática só é permitida quando a falha foi classificada como recuperável e há evidência dos resultados de todas as chamadas despachadas. O orçamento persistido admite até três retentativas automáticas, quatro tentativas no total.

A compactação comprovada após o encerramento físico da sessão anterior autoriza a continuação com o hash do resumo exato e conserva os IDs das chamadas anteriores. Se o navegador já concluiu a resposta, a sessão ainda retida pode reaproveitar seu resultado. Não há restauração de abas, promessas, tokens, vínculos MCP ou ferramentas em andamento após reinício. O journal não garante execução única de efeitos externos nem deduplicação semântica entre revisões lógicas diferentes. A persistência de proveniência dos checkpoints é detalhada na Fase 6. A geração é registrada, mas não há fencing de escritores concorrentes por geração; a implementação depende do encerramento físico e da serialização do proprietário no processo.

O recurso fica desativado por padrão até validação em sessões reais. Para experimentar no PowerShell, configure `$env:CODEX_CHATGPT_WEB_EXECUTION_JOURNAL = '1'` somente no processo de desenvolvimento. O arquivo normal é `runtime/execution-journal.sqlite` dentro de `getConfigDir()`. O launcher DEV usa sua raiz de estado própria; o modo manual Zero Risk não utiliza o journal. Desativar a variável volta ao fluxo anterior, sem apagar o banco, mas também desativa as garantias adicionais de recuperação. Não altere a configuração durante uma execução pendente.

Retenção padrão de sete dias, 2.048 identidades de execução e 64 MiB de dados lógicos de replay, com até 4.096 IDs de chamadas e 64 aliases por execução. A expiração de payloads não elimina identidades cujo estado ainda é incerto. A capacidade pode se esgotar e exigir intervenção; não há limpeza automática desses registros por idade. Não são gravados os argumentos ou resultados das ferramentas, somente suas identidades e a evidência de recebimento. Eventos de rodadas terminais elegíveis são retidos para reprodução; o orçamento não limita o tamanho físico do SQLite.

### Validação da Fase 2

- Suíte principal antes das últimas correções de tratamento de I/O e opções em memória: 1.193 aprovados, 128 ignorados, 2 falhas em 92 arquivos. As duas falhas são EPERM ao criar links simbólicos em `tests/codex-integration.test.ts`, também observadas na Fase 1. A equivalência independente com a base permanece pendente.
- Após as correções: typecheck aprovado; 36 testes aprovados entre journal e layout do runtime (12 do journal e 24 de layout), 276 asserções; 17 testes focados no harness, 268 asserções, nenhuma falha. Cobrem reinício de processo, desconexão, opções divergentes, falha de gravação terminal, resultados pendentes, retentativas e compactação.
- O teste de integração DEV com o journal explicitamente ativado também passou (1 teste, 5 asserções), usando navegador simulado e broker real. Os testes de integração de navegador são simulados; não houve validação em uma sessão autenticada ao vivo, medição de desempenho do journal ou nova execução completa após as correções finais.

## Fase 3 — streaming orientado a eventos e compatibilidade Windows

O produtor SSE no Windows passa a responder à demanda do ReadableStream com uma única operação assíncrona desacoplada de pull(), eliminando a sondagem de capacidade a cada 5 ms. O callback pull() continua síncrono para preservar a compatibilidade com Bun no Windows. A leitura do adaptador pausa quando a capacidade do stream é atingida. A implementação assíncrona nativa de pull() para outros sistemas, o heartbeat, o protocolo SSE e o observador de ciclo de vida HTTP do Windows permanecem. O fechamento durante uma leitura do adaptador ignora o evento ou erro tardio, evitando persistência de uma resposta após cancelamento e chamadas duplicadas ao callback de cancelamento.

Os testes específicos de links simbólicos do core e launcher agora verificam a capacidade efetiva do processo no diretório temporário. No Windows, apenas EPERM, EACCES e ENOTSUP permitem ignorar os testes que dependem dessa capacidade. As variantes do launcher com arquivo comum continuam sendo exercitadas. Nenhuma política do sistema foi alterada.

### Validação da Fase 3

- Bun 1.4.0 no Windows: typecheck aprovado; suíte core completa com 1.202 aprovados, 130 ignorados e nenhuma falha, 10.587 asserções em 92 arquivos.
- Launcher: 443 aprovados, 6 ignorados, 1 falha de 450 testes. O PowerShell recusou carregar o script de teste do instalador com UnauthorizedAccess; o mesmo erro foi reproduzido fora do perfil temporário. A validação do instalador continua pendente; a política do sistema foi preservada.
- Testes focados: 105 aprovados, 2 ignorados no core; 60 aprovados, 2 ignorados no launcher. Os quatro testes de links simbólicos ignorados registram a indisponibilidade EPERM, enquanto as duas novas variantes de rollback com arquivo comum foram aprovadas.
- Os testes SSE incluem pausa/retomada de leitura, cancelamento pendente, desconexão HTTP real e cinco fluxos HTTP simultâneos. O teste de backpressure direto comprova o comportamento do produtor, não um limite de buffer ponta a ponta: o observador do ciclo de vida HTTP do Windows ainda utiliza tee(). Não há benchmark de CPU/latência do novo produtor, execução em macOS/Linux nativos ou validação autenticada ao vivo.

## Fase 4 — agendamento e concorrência

- Cinco vagas por registro de sessões. Uma vaga continua ocupada durante o encerramento físico do navegador, mesmo após a resposta lógica, cancelamento ou remoção da entrada. A verificação de atividade usada por health, drain e shutdown contabiliza também o encerramento físico e as sessões externas do broker.
- A fila em memória admite até 64 observadores pendentes e espera até 30 segundos por ingresso. Novas execuções automáticas são admitidas em ordem FIFO; replays da mesma chave podem reutilizar a sessão existente sem consumir outra vaga. A fila revalida a identidade e a propriedade da conversa ao despertar, e não cria runtime nem reserva uma entrada no journal antes da admissão.
- Cancelamento do observador, da sessão, da identidade nativa ou do registro remove as entradas pendentes correspondentes; uma concessão ainda não consumida continua cancelável. Excesso ou expiração da fila produz `chatgpt_browser_capacity` (503, sem retry automático). O recibo de cancelamento conta observadores pendentes individualmente.
- A espera por encerramento do proprietário anterior mantém sua lógica própria e não bloqueia a cabeça da fila. Os 30 segundos são por ingresso na fila, não um limite geral da requisição. A fila não é persistida nem coordena processos distintos, launcher ou broker externo; os demais limites existentes permanecem independentes. Zero Risk manual e compactação estruturada não entram na fila automática.
- Os testes exercitam cinco encerramentos físicos pendentes, FIFO, reuso da mesma execução sob saturação, cancelamento após concessão, limite e timeout da fila, espera por proprietário e heartbeat durante admissão. Os mocks de liveness são encerrados explicitamente para não deixar vagas físicas órfãs entre testes.
### Validação da Fase 4

- Windows / Bun 1.4.0: typecheck aprovado e suíte core completa com 1.209 aprovados, 130 ignorados e 0 falhas, 10.642 asserções em 92 arquivos (282,40 s). As oito falhas anteriores de lifecycle desapareceram após encerrar os mocks de liveness que deixavam duas vagas físicas ocupadas.
- O launcher não foi modificado nesta fase. Permanece a ressalva do instalador PowerShell da fase 3. Não houve navegação autenticada real nem execução em macOS/Linux nativos.

## Fase 5 — modularização da execução de turnos

- `turn-feeds.ts` concentra os feeds de texto e eventos de raciocínio/comentários; `turn-identity.ts` concentra as chaves de execução, rodada, retentativa, propriedade e linhagem de instruções/compactação. `turn-execution.ts` mantém as exportações anteriores, sem alterar os corpos extraídos ou o protocolo do broker.
- O teste de revogação registra a rejeição da promessa antes de revogar o turno, verifica separadamente o resultado da invocação e a invalidação do vínculo, e encerra o broker em `finally`. Isso elimina o travamento observado no teste isolado com Bun 1.4.0 no Windows; nenhuma semântica de revogação ou de encerramento do transporte foi alterada.

### Validação da Fase 5

- Windows / Bun 1.4.0: typecheck aprovado; suíte core completa com 1.212 aprovados, 130 ignorados e 0 falhas, 10.661 asserções em 93 arquivos (243,71 s). O teste de revogação passou cinco vezes consecutivas em isolamento, além da suíte completa.
- Launcher: 443 aprovados, 6 ignorados e 1 falha em 450 testes. A falha continua restrita ao teste do instalador Windows, cujo script é bloqueado pela política de execução do PowerShell (`UnauthorizedAccess`). A política foi preservada.
- A modularização foi limitada aos feeds e à identidade de turnos para manter a alteração revisável; execução autenticada ao vivo e validação nativa em macOS/Linux permanecem pendentes.

## Fase 6 — checkpoints e compactação estruturada

- A proveniência dos handoffs concluídos pode ser recuperada após reinício em um armazenamento SQLite separado, com WAL e sincronização FULL. O registro versionado conserva o hash do resumo exato, os hashes das revisões de origem e o contexto nativo restaurável de objetivos/delegações, isolados por perfil, thread, turno, modelo e esforço. O checksum detecta corrupção acidental do payload; não autentica modificações realizadas por terceiros no banco local.
- O recurso é experimental e usa a mesma ativação manual do journal da Fase 2 (`CODEX_CHATGPT_WEB_EXECUTION_JOURNAL=1`). O arquivo de produção é `runtime/execution-journal.sqlite.checkpoints.sqlite`; o DEV utiliza `runtime/dev-chat/compaction-checkpoints.sqlite` dentro de seu perfil. Sem ativação, o registro em memória mantém o comportamento anterior. Zero Risk manual e previsões do compositor não usam esta persistência.
- A retenção durável é de sete dias desde o último uso aceito, até 256 registros, 32 MiB de payloads totais e 2 MiB por registro. A substituição e a poda ocorrem em uma transação; registros expirados, corrompidos ou com estrutura inválida são rejeitados. Os limites são lógicos, sem garantia de tamanho físico do SQLite ou WAL.
- Uma falha de escrita desativa a leitura do arquivo no processo afetado e permite continuar com o registro em memória. Após reinício, somente a última gravação efetivamente confirmada pode estar disponível, inclusive uma versão anterior se sua substituição falhou. Não há fencing entre processos nem restauração de sessões físicas, tokens, capacidades MCP ou invocações pendentes. O journal continua responsável pela evidência de execução.
- Os formatos v1, v2 e memento, o limite de contexto, os checkpoints privados da Luna e os contratos de ferramentas permanecem inalterados.

### Validação da Fase 6

- Windows / Bun 1.4.0: typecheck aprovado; suíte core completa com 1.223 aprovados, 130 ignorados e 0 falhas, 10.730 asserções em 94 arquivos (259,54 s). Os 11 testes específicos cobrem reinício real de processo, isolamento, resumo exato, substituição, retenção, corrupção, falha de escrita, restauração de objetivos/delegações, precedência de steering e integração HTTP com e sem streaming.
- Launcher: 443 aprovados, 6 ignorados, 1 falha em 450 testes. O teste do instalador Windows reproduziu o bloqueio ambiental preexistente do PowerShell (`UnauthorizedAccess`); a política não foi alterada.
- A ativação continua experimental. Navegação autenticada real e execução nativa em macOS/Linux permanecem pendentes.

## Fase 7 — dashboard de monitoramento, métricas e PT-BR

- O painel de Atividade exibe CPU, memória residente e tempo de execução do processo principal do launcher e do daemon Responses. A CPU representa a utilização equivalente a um núcleo lógico e pode exceder 100%. A primeira amostra, contadores indisponíveis e reinícios não geram estimativas fictícias. Os processos do navegador e do túnel ficam fora das métricas.
- O endpoint `GET /healthz` acrescenta contadores agregados de processo, ocupação das cinco vagas físicas locais (incluindo encerramentos) e fila de admissão local. O painel também apresenta turnos HTTP e de navegador ativos e o estado de admissão. Os contratos anteriores de health, drain e resume são preservados.
- O launcher coleta as métricas a cada três segundos após a conclusão da amostra anterior, enquanto o painel está montado. A coleta é de leitura, valida a identidade do daemon supervisionado e não exporta logs, tokens ou conteúdo dos turnos. No perfil DEV, os dados do daemon permanecem indisponíveis.
- A localização Português (Brasil) abrange as 320 chaves dos catálogos existentes do launcher, limites e diálogos nativos, além das novas mensagens do painel. O painel usa inglês como fallback para os demais idiomas. Mensagens desconhecidas do backend preservam o comportamento anterior.

### Validação da Fase 7

- Windows / Bun 1.4.0: typecheck aprovado; suíte core completa com 1.224 aprovados, 130 ignorados e 0 falhas, 10.989 asserções em 95 arquivos (258,60 s).
- Launcher: typecheck e build do renderer aprovados; suíte completa com 449 aprovados, 6 ignorados e 0 falhas em 455 testes. O teste do instalador Windows passou após o usuário ajustar a política de execução do PowerShell para `RemoteSigned`.
- Os testes verificam contadores agregados, amostragem de CPU, reinício do daemon, dados indisponíveis, isolamento do perfil DEV, coleta concorrente, integração de IPC e localização. O build informa um aviso de tamanho do bundle minificado; não há validação de navegador autenticado ao vivo, benchmark de carga do painel ou execução nativa em macOS/Linux nesta fase.

## Fase 8 — validação multiplataforma e preparação do release

- O workflow Release passa a aceitar execução manual para construir e validar os cinco destinos nativos sem publicar. A publicação permanece condicionada ao sucesso dos builds e ao evento de push de uma tag de versão. As permissões de escrita ficam restritas ao job de publicação.
- A verificação executa testes e smoke antes da auditoria, mantendo a auditoria obrigatória para aprovar o release. Vite foi atualizado para 6.4.6 e as versões vulneráveis de semver foram corrigidas dentro de suas versões principais. Como app-builder-lib e node-gyp ainda declaram tar 7, o launcher fixa tar 8.1.9 e aplica um patch pequeno e versionado ao node-gyp 12.4.0 para fornecer o stream à nova API de extração, conservando o filtro e a verificação SHA-256. O teste usa o caminho real de instalação de cabeçalhos via HTTP local, verifica os arquivos extraídos e a rejeição de checksum incorreto. CI e Release usam Node 24. A auditoria removeu todas as exceções de tar, mantendo somente a exceção preexistente de glob 7 restrita às ferramentas de build.
- O smoke do pacote Windows ganhou a opção `--windows-unpacked <diretório>` para testar a distribuição empacotada sem executar o instalador nem alterar o launcher instalado. O smoke NSIS padrão do CI permanece inalterado.
- As notas propostas, a matriz de plataformas e os critérios de publicação estão em [release-candidate.md](release-candidate.md). A versão atual permanece 6.2.2; 6.3.0 é uma sugestão para o próximo release, ainda sem tag nova ou publicação.

### Validação da Fase 8

- Windows x64 / Bun 1.4.0 / Node 24: `bun run verify` aprovado integralmente. Core completo com 1.224 aprovados, 130 ignorados e 0 falhas, 10.989 asserções em 95 arquivos (250,50 s). Launcher completo com 450 aprovados, 6 ignorados e 0 falhas em 456 testes. Typechecks, build do renderer, instalação com lockfiles congelados, sincronização de versão, geração de notices e smoke do runtime relocável aprovados. Auditoria do core aprovada (105 pacotes), assim como a do launcher (341 pacotes e uma exceção preexistente).
- O pacote NSIS x64 foi gerado com o Bun baseline 1.4.0 validado por checksum; o smoke do aplicativo empacotado foi aprovado em diretório temporário (`PACKAGED_LAUNCHER_SMOKE_OK win32/x64`). O instalador real não foi executado, pois já existe uma instalação no computador. O YAML da matriz e a condição de publicação foram conferidos localmente.
- A máquina não tem WSL instalado e não dispõe de executores macOS/Linux nativos locais. As quatro combinações macOS/Linux e o teste de instalação NSIS em ambiente descartável continuam pendentes no CI; também não houve sessão autenticada real. A branch de desenvolvimento foi enviada ao fork Nexus-Projects01/codex-chatgpt-web. Na primeira execução manual ([50155255909](https://github.com/Nexus-Projects01/codex-chatgpt-web/actions/runs/50155255909)), Windows x64 (incluindo o smoke NSIS), Linux x64 (incluindo a verificação ABI em Arch) e Linux arm64 aprovaram verificação, empacotamento, smoke e upload dos artefatos. macOS x64 falhou em um teste de cancelamento: child_process retornou um AbortError genérico enquanto o teste esperava o motivo da perda de propriedade. A correção preserva signal.reason quando a operação é abortada e verifica o cancelamento após o retorno do subprocesso. O runner macOS arm64 não adquiriu o job por falta de capacidade; os dois destinos macOS ainda precisam de validação. O job de publicação foi ignorado. O aviso de tamanho do bundle do renderer permanece.

## Próximas fases

| Fase | Escopo | Estado |
| --- | --- | --- |
| 0 | Referência e benchmarks | Benchmark de persistência disponível |
| 1 | SQLite, migração e retenção | Implementada; validação específica aprovada; suíte completa com ressalvas Windows |
| 2 | Recuperação de sessões e deduplicação de ferramentas | Implementada experimentalmente; ativação manual e validação real pendente |
| 3 | Streaming orientado a eventos e compatibilidade Windows | Implementada; core aprovado; instalador PowerShell e outras plataformas pendentes |
| 4 | Agendamento e concorrência, mantendo cinco abas | Implementada; core aprovado |
| 5 | Modularização de componentes extensos | Implementada no fluxo de turnos; core aprovado |
| 6 | Checkpoints e compactação estruturada | Implementada experimentalmente; core aprovado; validação real pendente |
| 7 | Dashboard, recursos e PT-BR | Implementada; core e launcher aprovados no Windows |
| 8 | Validação multiplataforma e release | Em validação; Windows e Linux aprovados no CI; macOS pendente |

Metas a validar com cargas representativas: crescimento aproximadamente linear do histórico persistido, redução de memória e CPU na operação real, ausência de reexecução automática de ferramentas cujo resultado é incerto e compatibilidade com os protocolos existentes. O benchmark de persistência isolado não comprova essas metas gerais.
