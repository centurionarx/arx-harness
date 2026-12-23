# Acesso e segurança

[English](security.md) | Português

A Web UI controla um agent (agente) que pode ler arquivos, executar ferramentas e usar as credenciais disponíveis ao processo host. Trate o acesso a essa UI como acesso ao ambiente de operação do agent, não como um painel somente leitura.

## Acesso local

O perfil Web escuta em `127.0.0.1:3080` por padrão. Mantenha esse endereço de loopback para uso pessoal e não encaminhe sua porta em um roteador para uma rede não confiável. Outros processos e usuários com acesso ao mesmo host ainda podem alcançar o loopback, então execute o harness com uma conta de sistema operacional em que você confie.

O [servidor HTTP](../../../packages/host/webserver/README.md#known-limitations-and-deferred-work) não autentica nenhuma requisição e não oferece TLS nem política de origem, por isso o perfil Web escuta só no loopback. `--host 0.0.0.0` é recusado, e um arquivo de configuração que escuta em `0.0.0.0` falha na inicialização, a menos que o servidor rode a composição autenticada com um provedor de identidade web. Uma seleção de workspace ou um diálogo de aprovação não autentica um cliente de navegador.

<a id="remote-access-through-ssh"></a>

## Acesso remoto por SSH

Para um host remoto pessoal, mantenha o harness escutando no loopback e use um túnel SSH autenticado em vez de expor a porta Web. Inicie o harness no host remoto com `arx web --no-open` e execute este comando na sua máquina, substituindo `user@host` pelo destino SSH:

```sh
ssh -N -L 127.0.0.1:13080:127.0.0.1:3080 user@host
```

Abra `http://127.0.0.1:13080` localmente. A escuta local do túnel também fica restrita ao loopback; encerre o processo SSH quando não precisar mais do acesso. Se o harness remoto usar outra porta, substitua o último `3080` por ela.

Em um host sem sessão gráfica para abrir um navegador, o cartão **Native product accounts** na página Models lista o login por código de dispositivo antes do login pelo navegador para o Codex — o Claude Code só oferece login pelo navegador — e mostra um aviso; o login por código de dispositivo dispensa o encaminhamento de porta. O cartão **OpenAI Codex chat models** não reordena: seu fluxo pergunta qual método de login usar, navegador ou código de dispositivo, e mostra um aviso recomendando o código de dispositivo; seu método de navegador já oferece seu próprio campo para colar o código ou o endereço de retorno. O login pelo navegador de qualquer um dos dois cartões ainda funciona nesse host: depois de fazer login, seu navegador é redirecionado para um endereço localhost que não carrega no seu computador. Copie o endereço completo dessa página na barra de endereço — incluindo tudo depois de `?` — e cole-o no campo de endereço de retorno que o cartão de login mostra.

Encaminhar a porta do callback também funciona, como alternativa a colar o endereço. O Codex atende seu callback do navegador em `http://localhost:1455/auth/callback`, e passa para `http://localhost:1457/auth/callback` quando a porta 1455 já está em uso no host remoto, então um túnel que encaminhe o callback deve incluir as duas portas:

```sh
ssh -N -L 127.0.0.1:13080:127.0.0.1:3080 -L 1455:127.0.0.1:1455 -L 1457:127.0.0.1:1457 user@host
```

Esses encaminhamentos não indicam endereço local, então cada um escuta em todos os endereços de loopback para os quais `localhost` pode resolver no seu navegador. O login do Claude Code, que recebe um código colado, também dispensa o encaminhamento.

## Requisitos de deploy em rede

Um deploy que não possa usar um túnel precisa de uma camada de acesso operada separadamente. Antes de torná-lo acessível a outras máquinas:

- Exija acesso autenticado e autorizado a toda rota HTTP e conexão com upgrade, não apenas à página HTML.
- Termine TLS e aplique a política de origem de navegador desejada nessa camada de acesso.
- Rode a camada de acesso no mesmo host e encaminhe para `127.0.0.1`. O backend escuta só no loopback, e proteger uma URL pública não protege uma segunda rota direta ao backend.
- Encaminhe um `Host` declarado com `--trusted-host`, normalmente o `Host` original do cliente, nunca o endereço de loopback. Os métodos de configuração e de controle do host (configurações, credenciais, autorização e contas nativas, presets de agente, descoberta de modelos, e os diálogos e o encerramento do host) aceitam só requisições cujo `Host` seja loopback. Um proxy que o reescreve, como o nginx faz por padrão em `proxy_pass http://127.0.0.1:3080` ao enviar `Host: 127.0.0.1:3080`, libera esses métodos para todo cliente que a camada de acesso admitir.
- Verifique que requisições sem autenticação e origens não permitidas sejam rejeitadas, incluindo upgrades WebSocket, downloads e requisições de API.
- Use uma identidade de sistema operacional dedicada e estado e credenciais separados para usuários que não devam compartilhar autoridade. O processo Web compartilhado não é uma fronteira de isolamento entre tenants.

Esses controles são responsabilidades do deploy, não funcionalidades ativadas por uma configuração do harness. Não exponha o servidor diretamente antes de configurá-los e testá-los.

## Permissões de ferramentas e credenciais

Escolha a política de sistema de arquivos mais restrita que permita a tarefa, revise as mudanças de permissão solicitadas e instale somente plugins e predefinições confiáveis. Os [modos de sandbox](../../../packages/sandbox/sandbox/README.md#known-limitations-and-deferred-work) descrevem efeitos sobre arquivos; não prometem isolamento de rede nem de credenciais. Use um ambiente isolado de forma independente quando essas restrições forem necessárias.

Nos modos somente leitura e escrita no workspace, as ferramentas `workflow`, `ralph` e `run_code` executam um script em um programa próprio, sob a mesma barreira de um comando de shell. O script não executa quando a barreira não está disponível. Sob a barreira, os caminhos relativos de um script começam na pasta do projeto, e os programas que o script deixa rodando param com ele, exceto os que se separam em uma sessão própria. A barreira impede mudanças em arquivos que o modo não permite. Ela não impede que um comando ou um script leia seus arquivos ou use a rede. No Windows a barreira é parcial. Com acesso total não há barreira, e um script pode fazer tudo o que o harness pode.

Armazene credenciais pelo provedor de credenciais configurado, em vez de em prompts ou arquivos do repositório. Proteja o diretório do harness e seus backups com controles de acesso do sistema operacional. Ocultar campos secretos nas respostas de configurações não impede que um plugin confiável ou uma ferramenta autorizada use credenciais disponíveis ao processo.
