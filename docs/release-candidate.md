# Preparação do próximo release

Base publicada e versão atual dos manifests: `6.2.2`. A próxima versão sugerida é `6.3.0`, por reunir novas funcionalidades compatíveis. A numeração final e a tag ficam reservadas à publicação aprovada; não reutilizar a tag `v6.2.2`.

## Notas propostas

- Persistência incremental SQLite com deduplicação de histórico, migração e retenção.
- Journal de execução e checkpoints de compactação estruturada experimentais, com ativação manual.
- Streaming SSE orientado a eventos no Windows e fila de admissão que respeita as cinco vagas físicas de navegador até o fim do encerramento.
- Modularização dos feeds e da identidade de turnos, preservando os protocolos existentes.
- Painel de atividade com métricas locais de processos e concorrência, além de Português (Brasil) no launcher.

## Matriz nativa de release

| Destino | Runtime | Launcher |
| --- | --- | --- |
| Windows x64 | ZIP (Bun baseline) | NSIS EXE |
| macOS arm64 | TAR.GZ | DMG e ZIP |
| macOS x64 | TAR.GZ | DMG e ZIP |
| Linux x64 | TAR.GZ | AppImage |
| Linux arm64 | TAR.GZ | AppImage |

O workflow Release pode ser executado manualmente, quando disponível no GitHub Actions, para validar a matriz sem publicar. O job de publicação depende de todos os builds e executa somente em push de uma tag `v*`. O workflow CI continua validando mudanças em pull requests. O empacotamento exige o sistema operacional e a arquitetura correspondentes.

## Critérios antes da publicação

- [ ] Resolver a auditoria pendente do `tar` usado pelo electron-builder sem forçar uma versão principal incompatível nem ampliar a lista de exceções.
- [ ] Aprovar as suítes completas, runtime relocável, empacotamento e smoke nativo nos cinco destinos. Para Windows com launcher instalado, usar uma máquina descartável para validar o instalador NSIS; o smoke local opcional `--windows-unpacked` valida o aplicativo empacotado sem executar o instalador.
- [ ] Verificar assinaturas dos pacotes macOS, compatibilidade ABI do AppImage Linux e runtime Windows baseline.
- [ ] Testar em um perfil isolado uma sessão autenticada real e os modos existentes, incluindo journal e checkpoints quando explicitamente habilitados.
- [ ] Confirmar a versão, sincronizar os manifests, links, runtime e instalador conforme `bun run check-version`, e revisar as notas finais.
- [ ] Validar os nomes, a integridade SHA-256 e a presença de todos os artefatos antes de criar a tag e publicar. A publicação é uma etapa separada da preparação local.

Não instalar o candidato sobre o perfil em uso durante a validação. Nenhum artefato temporário produzido com a versão `6.2.2` deve ser distribuído como o próximo release.
