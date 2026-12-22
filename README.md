# EquipControl — Gestão de Contas

Controle das contas a pagar (notas e boletos) mês a mês, no mesmo estilo do EquipControl de equipamentos.

> **Dados de demonstração.** O banco de exemplo (`data/contas.sqlite`) e a planilha de origem foram anonimizados: fornecedores, números de NF/documento e nomes de pessoas são fictícios, e os logs e as senhas foram removidos. Nada aqui corresponde a dados reais.

## Como rodar

1. Instale o Node.js (o mesmo que você já usa no EquipControl).
2. Dê dois cliques em `INICIAR.bat` (na primeira vez ele roda `npm install` sozinho).
   - Atalho: copie a pasta `node_modules` do EquipControl para cá e pule a instalação.
3. Abra no navegador: `http://localhost:3001`

A porta é **3001** para não conflitar com o EquipControl de equipamentos (porta 3000). Os dois podem rodar juntos.

## Login

O banco de exemplo já vem com o usuário administrador de demonstração:

| Usuário | Senha |
|---|---|
| `admin` | `teste123` |

O usuário `operador` existe, mas está sem senha (`REDACTED`) e não consegue entrar até que o administrador defina uma senha para ele pela tela de usuários.

Se quiser recriar tudo do zero, feche o sistema, apague `data/contas.sqlite` e inicie de novo: o banco é recriado a partir de `seed/contas-seed.json`.

> **Atenção:** esta senha é pública. Use-a só para testar e **troque-a no primeiro acesso** se o sistema for ficar acessível na rede (ex.: pelo celular).

## Acessar pelo celular

Com o PC ligado e o celular no mesmo Wi-Fi: `http://IP-DO-PC:3001` (ex.: `http://192.168.0.X:3001`).
Se não abrir, libere a porta no firewall (PowerShell como administrador):

```
netsh advfirewall firewall add rule name="EquipControl Contas" dir=in action=allow protocol=TCP localport=3001
```

| Perfil | O que pode |
|---|---|
| Administrador | Tudo: usuários, logs, cadastrar, editar, excluir |
| Operador | Cadastrar, editar, marcar entregas, exportar e imprimir (não exclui) |
| Visualizador | Somente consulta, exportar e imprimir |

## O que o sistema faz

- **Contas por mês**, como as abas de uma planilha (AGO/2026, SET/2026...) + visão "Todos". Colunas: instituição, NF/DOC, parcela, valor, emissão, vencimento, data de entrega, situação e observações.
- **Nova conta** com vencimento em data específica ou "todo mês no dia X" (ex.: `15/MÊS`). Se a parcela for `1/3`, pode criar as parcelas 2/3 e 3/3 nos meses seguintes automaticamente.
- **Adicionar / ocultar mês** (＋ Mês / － Mês): o － Mês apenas **oculta** o mês (as contas não são excluídas e o mês sai da lista, do dashboard e dos totais). Para trazer de volta, clique em ＋ Mês e use “Mostrar” na lista de meses ocultos. Lançar uma conta num mês oculto também o reexibe. A ocultação é salva no servidor e vale para todos os usuários.
- **Marcar como entregue** (botão ✓): já preenche "NOME dd/mm/aaaa TI hh:mm" no campo de entrega.
- **Gerar recorrentes**: cria no mês selecionado as contas fixas mensais que ainda não existem.
- Avisos: ⚠ quando o vencimento cai fora do mês da aba; "Atrasada / Vence em Nd" nas contas não entregues; aviso de conta duplicada (mesma instituição + NF + parcela).
- Busca, filtro de situação, ordenação por coluna, total do que está filtrado, **exportar CSV** (abre no Excel) e **imprimir** a lista do mês.
- Dashboard (total por mês, maiores instituições, entregas pendentes, vencimentos dos próximos 7 dias), modo noturno e layout para celular.
- Logs de auditoria gravados pelo servidor (quem criou, editou, excluiu, entrou).

## Segurança

Diferente da versão de equipamentos, aqui o login é validado **no servidor**: as senhas ficam com hash (scrypt) no banco e nunca vão para o navegador; toda ação exige sessão válida e as permissões são conferidas no servidor.

## Onde ficam os dados / backup

`data/contas.sqlite` — para fazer backup, copie esse arquivo (com o sistema fechado).
Os dados de `seed/contas-seed.json` são importados uma só vez, na primeira execução. Para reimportar do zero, apague `data/contas.sqlite` (isso apaga tudo o que foi lançado depois).

## Observações sobre a importação

- Situação em branco na planilha de origem é importada como "Não entregue"; linhas sem NF e sem valor aparecem como "Aguardando fatura".
- Datas inválidas ou digitadas como texto são convertidas quando possível (ex.: `31/09/2026` não existe e fica registrada na observação da conta).
- Alguns vencimentos podem estar em mês diferente da aba (ex.: `15/01/2027` na aba de dezembro) — são mantidos como estavam e marcados com ⚠.
- Linhas repetidas (mesma NF/parcela lançada duas vezes) são importadas como estão; revise e exclua o que for duplicado.

## Arquivos

```
INICIAR.bat            inicia o sistema
server.js              servidor (API + banco SQLite)
package.json           dependência: better-sqlite3
public/index.html      tela do sistema
public/favicon.svg     ícone
seed/contas-seed.json  dados de exemplo (importados na 1ª execução)
data/                  banco de dados (criado automaticamente)
```
## Idealizadores e atualizações

Atualizações de layout e apresentação dos dados por **Gabriel Eugênio** e **Maiara Junia**.
