require('dotenv').config();

const fs = require('node:fs');
const path = require('node:path');
const {
  Client, GatewayIntentBits, Partials, REST, Routes,
  SlashCommandBuilder, EmbedBuilder, ActionRowBuilder,
  StringSelectMenuBuilder, ModalBuilder, TextInputBuilder,
  TextInputStyle, ChannelType, PermissionFlagsBits
} = require('discord.js');

const TOKEN = process.env.TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const GUILD_ID = process.env.GUILD_ID || '';
const DATA_FILE = path.join(__dirname, 'vendas.json');

if (!TOKEN || !CLIENT_ID) {
  console.error('Configure TOKEN e CLIENT_ID nas variáveis de ambiente.');
  process.exit(1);
}

const defaults = {
  salesChannelId: '',
  logChannelId: '',
  ticketCategoryId: '',
  deliveryRoleId: '',
  responsibleRoleIds: [],
  products: [],
  tickets: {},
  panel: {
    title: '🛒 LOJA | CATÁLOGO DE PRODUTOS',
    description: 'Selecione um produto no menu abaixo para iniciar sua compra.',
    image: '',
    footer: 'Atendimento automático • Loja oficial'
  },
  ticket: {
    title: '🧾 COMPRA INICIADA',
    description: 'Sua solicitação foi registrada. Aguarde um responsável para concluir o atendimento.',
    image: ''
  }
};

function loadData() {
  try {
    if (!fs.existsSync(DATA_FILE)) {
      fs.writeFileSync(DATA_FILE, JSON.stringify(defaults, null, 2));
      return structuredClone(defaults);
    }
    const saved = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    return {
      ...structuredClone(defaults),
      ...saved,
      panel: { ...defaults.panel, ...(saved.panel || {}) },
      ticket: { ...defaults.ticket, ...(saved.ticket || {}) },
      products: Array.isArray(saved.products) ? saved.products : [],
      tickets: saved.tickets || {},
      responsibleRoleIds: Array.isArray(saved.responsibleRoleIds) ? saved.responsibleRoleIds : []
    };
  } catch (error) {
    console.error('Erro ao ler vendas.json:', error);
    return structuredClone(defaults);
  }
}

let data = loadData();

function saveData() {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

function money(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) : 'R$ 0,00';
}

function safeText(value, fallback) {
  const text = String(value || '').trim();
  return text || fallback;
}

function isAdmin(member) {
  return member.permissions.has(PermissionFlagsBits.Administrator) ||
    member.permissions.has(PermissionFlagsBits.ManageGuild);
}

function canManageTicket(interaction, ticket) {
  if (isAdmin(interaction.member)) return true;
  if (ticket && ticket.responsibleRoleIds && ticket.responsibleRoleIds.some(id => interaction.member.roles.cache.has(id))) return true;
  return false;
}

function panelEmbed() {
  const embed = new EmbedBuilder()
    .setColor(0x5865F2)
    .setTitle(safeText(data.panel.title, defaults.panel.title))
    .setDescription(safeText(data.panel.description, defaults.panel.description));
  if (data.panel.image) embed.setImage(data.panel.image);
  if (data.panel.footer) embed.setFooter({ text: data.panel.footer });
  return embed;
}

function productMenu() {
  const available = data.products.filter(p => Number(p.stock) > 0);
  const menu = new StringSelectMenuBuilder()
    .setCustomId('sale_product')
    .setPlaceholder('Selecione um Produto abaixo')
    .setMinValues(1)
    .setMaxValues(1);

  if (!data.products.length) {
    menu.addOptions({ label: 'Nenhum produto cadastrado', value: 'none', description: 'A loja ainda não possui produtos.' });
  } else {
    menu.addOptions(data.products.slice(0, 25).map(p => ({
      label: String(p.name).slice(0, 100),
      value: String(p.id),
      description: (money(p.price) + ' • Estoque: ' + Number(p.stock)).slice(0, 100)
    })));
  }
  return new ActionRowBuilder().addComponents(menu);
}

async function sendLog(guild, embed) {
  if (!data.logChannelId) return;
  const channel = await guild.channels.fetch(data.logChannelId).catch(() => null);
  if (channel && channel.isTextBased()) await channel.send({ embeds: [embed] }).catch(() => null);
}

async function openTicket(interaction, product) {
  const guild = interaction.guild;
  const existing = Object.entries(data.tickets).find(([, t]) => t.buyerId === interaction.user.id && t.status === 'pending' && t.guildId === guild.id);
  if (existing) {
    const oldChannel = await guild.channels.fetch(existing[0]).catch(() => null);
    if (oldChannel) {
      await interaction.reply({ content: 'Você já possui uma compra em andamento: ' + oldChannel, ephemeral: true });
      return;
    }
    delete data.tickets[existing[0]];
    saveData();
  }

  if (Number(product.stock) <= 0) {
    await interaction.reply({ content: '❌ Este produto está sem estoque no momento.', ephemeral: true });
    return;
  }

  const overwrites = [
    { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
    { id: interaction.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles, PermissionFlagsBits.EmbedLinks] },
    { id: interaction.client.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.ManageChannels] }
  ];

  const validRoles = [];
  for (const roleId of data.responsibleRoleIds) {
    const role = guild.roles.cache.get(roleId);
    if (role) {
      validRoles.push(roleId);
      overwrites.push({ id: roleId, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] });
    }
  }

  let category = null;
  if (data.ticketCategoryId) {
    const candidate = await guild.channels.fetch(data.ticketCategoryId).catch(() => null);
    if (candidate && candidate.type === ChannelType.GuildCategory) category = candidate;
  }

  const channel = await guild.channels.create({
    name: 'compra-' + interaction.user.username.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 18),
    type: ChannelType.GuildText,
    parent: category ? category.id : undefined,
    permissionOverwrites: overwrites,
    topic: 'Compra pendente | Cliente: ' + interaction.user.id + ' | Produto: ' + product.id
  });

  product.stock = Number(product.stock) - 1;
  data.tickets[channel.id] = {
    guildId: guild.id,
    buyerId: interaction.user.id,
    productId: product.id,
    productName: product.name,
    price: Number(product.price),
    status: 'pending',
    responsibleRoleIds: validRoles,
    createdAt: Date.now()
  };
  saveData();

  const embed = new EmbedBuilder()
    .setColor(0xF1C40F)
    .setTitle(safeText(data.ticket.title, defaults.ticket.title))
    .setDescription(safeText(data.ticket.description, defaults.ticket.description))
    .addFields(
      { name: 'Produto', value: String(product.name), inline: true },
      { name: 'Valor', value: money(product.price), inline: true },
      { name: 'Cliente', value: interaction.user.tag + ' (' + interaction.user.id + ')', inline: false },
      { name: 'Status', value: '🟡 Aguardando confirmação', inline: true }
    )
    .setFooter({ text: 'ID da compra: ' + channel.id });
  if (data.ticket.image) embed.setImage(data.ticket.image);

  await channel.send({
    content: '<@' + interaction.user.id + '>' + (validRoles.length ? ' ' + validRoles.map(id => '<@&' + id + '>').join(' ') : ''),
    embeds: [embed]
  });
  await interaction.reply({ content: '✅ Seu atendimento foi criado: ' + channel, ephemeral: true });
}

function centralMenu() {
  const menu = new StringSelectMenuBuilder()
    .setCustomId('admin_menu')
    .setPlaceholder('Selecione o que deseja configurar')
    .addOptions(
      { label: 'Adicionar produto', value: 'product_add', description: 'Cadastrar um novo produto' },
      { label: 'Alterar estoque', value: 'product_stock', description: 'Definir o estoque de um produto' },
      { label: 'Remover produto', value: 'product_remove', description: 'Excluir um produto do catálogo' },
      { label: 'Configurar canais', value: 'channels', description: 'Canal do painel e canal de logs' },
      { label: 'Configurar cargos', value: 'roles', description: 'Cargos responsáveis e cargo de entrega' },
      { label: 'Categoria dos tickets', value: 'category', description: 'Definir a categoria dos atendimentos' },
      { label: 'Personalizar painel', value: 'panel', description: 'Título, descrição, imagem e rodapé da loja' },
      { label: 'Personalizar ticket', value: 'ticket', description: 'Título, descrição e imagem do ticket' }
    );
  return new ActionRowBuilder().addComponents(menu);
}

function productSelect(customId, placeholder) {
  const menu = new StringSelectMenuBuilder()
    .setCustomId(customId)
    .setPlaceholder(placeholder)
    .setMinValues(1)
    .setMaxValues(1);
  if (!data.products.length) {
    menu.addOptions({ label: 'Nenhum produto cadastrado', value: 'none' });
  } else {
    menu.addOptions(data.products.slice(0, 25).map(p => ({
      label: String(p.name).slice(0, 100),
      value: String(p.id),
      description: ('Estoque: ' + Number(p.stock) + ' • ' + money(p.price)).slice(0, 100)
    })));
  }
  return new ActionRowBuilder().addComponents(menu);
}

function makeModal(id, title, fields) {
  const modal = new ModalBuilder().setCustomId(id).setTitle(title);
  for (const field of fields) {
    const input = new TextInputBuilder()
      .setCustomId(field.id)
      .setLabel(field.label)
      .setStyle(field.style || TextInputStyle.Short)
      .setRequired(field.required !== false);
    if (field.placeholder) input.setPlaceholder(field.placeholder);
    if (field.value) input.setValue(String(field.value).slice(0, 4000));
    if (field.maxLength) input.setMaxLength(field.maxLength);
    modal.addComponents(new ActionRowBuilder().addComponents(input));
  }
  return modal;
}

const commands = [
  new SlashCommandBuilder().setName('central').setDescription('Abrir a central administrativa da loja'),
  new SlashCommandBuilder().setName('painel-vendas').setDescription('Publicar o painel de vendas'),
  new SlashCommandBuilder().setName('aprovado').setDescription('Aprovar a compra neste ticket'),
  new SlashCommandBuilder().setName('cancelar-compra').setDescription('Cancelar a compra e devolver o estoque'),
  new SlashCommandBuilder().setName('fechar-ticket').setDescription('Fechar este ticket de compra')
].map(command => command.toJSON());

const client = new Client({
  intents: [GatewayIntentBits.Guilds],
  partials: [Partials.Channel]
});

async function registerCommands() {
  const rest = new REST({ version: '10' }).setToken(TOKEN);
  const route = GUILD_ID
    ? Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID)
    : Routes.applicationCommands(CLIENT_ID);
  await rest.put(route, { body: commands });
  console.log('Comandos registrados.');
}

client.once('ready', () => {
  console.log('Bot conectado: ' + client.user.tag);
});

client.on('interactionCreate', async interaction => {
  try {
    if (interaction.isChatInputCommand()) {
      if (interaction.commandName === 'central') {
        if (!isAdmin(interaction.member)) {
          await interaction.reply({ content: '❌ Você não tem permissão para acessar a central.', ephemeral: true });
          return;
        }
        await interaction.reply({
          content: '⚙️ **CENTRAL ADMINISTRATIVA | LOJA**\nEscolha uma opção no menu para configurar seu sistema.',
          components: [centralMenu()],
          ephemeral: true
        });
        return;
      }

      if (interaction.commandName === 'painel-vendas') {
        if (!isAdmin(interaction.member)) {
          await interaction.reply({ content: '❌ Apenas administradores podem publicar o painel.', ephemeral: true });
          return;
        }
        let target = interaction.channel;
        if (data.salesChannelId) {
          target = await interaction.guild.channels.fetch(data.salesChannelId).catch(() => null);
        }
        if (!target || !target.isTextBased()) {
          await interaction.reply({ content: '❌ Configure um canal de vendas válido na /central.', ephemeral: true });
          return;
        }
        await target.send({ embeds: [panelEmbed()], components: [productMenu()] });
        await interaction.reply({ content: '✅ Painel de vendas publicado em ' + target + '.', ephemeral: true });
        return;
      }

      if (['aprovado', 'cancelar-compra', 'fechar-ticket'].includes(interaction.commandName)) {
        const ticket = data.tickets[interaction.channelId];
        if (!ticket) {
          await interaction.reply({ content: '❌ Este canal não está registrado como ticket de compra.', ephemeral: true });
          return;
        }
        if (!canManageTicket(interaction, ticket)) {
          await interaction.reply({ content: '❌ Você não tem permissão para gerenciar esta compra.', ephemeral: true });
          return;
        }

        if (interaction.commandName === 'aprovado') {
          if (ticket.status !== 'pending') {
            await interaction.reply({ content: '⚠️ Esta compra já foi finalizada.', ephemeral: true });
            return;
          }
          const role = data.deliveryRoleId ? interaction.guild.roles.cache.get(data.deliveryRoleId) : null;
          if (!role) {
            await interaction.reply({ content: '❌ Configure um cargo de entrega válido na /central antes de aprovar.', ephemeral: true });
            return;
          }
          const buyer = await interaction.guild.members.fetch(ticket.buyerId).catch(() => null);
          if (!buyer) {
            await interaction.reply({ content: '❌ Não encontrei o cliente no servidor. A compra continua pendente.', ephemeral: true });
            return;
          }
          await buyer.roles.add(role, 'Compra aprovada pela equipe da loja');
          ticket.status = 'approved';
          ticket.approvedBy = interaction.user.id;
          ticket.finishedAt = Date.now();
          saveData();

          await interaction.reply({ content: '✅ Compra aprovada. O cargo ' + role + ' foi entregue ao cliente.' });
          const approvedEmbed = new EmbedBuilder()
            .setColor(0x2ECC71)
            .setTitle('✅ COMPRA APROVADA')
            .setDescription('A compra foi confirmada com sucesso.')
            .addFields(
              { name: 'Cliente', value: '<@' + ticket.buyerId + '>', inline: true },
              { name: 'Produto', value: ticket.productName, inline: true },
              { name: 'Valor', value: money(ticket.price), inline: true },
              { name: 'Responsável', value: '<@' + interaction.user.id + '>', inline: true }
            )
            .setTimestamp();
          await sendLog(interaction.guild, approvedEmbed);
          await buyer.send('✅ Sua compra de **' + ticket.productName + '** foi aprovada! O cargo **' + role.name + '** foi adicionado ao seu perfil.').catch(() => null);
          return;
        }

        if (interaction.commandName === 'cancelar-compra') {
          if (ticket.status !== 'pending') {
            await interaction.reply({ content: '⚠️ Esta compra já foi finalizada e o estoque não será alterado.', ephemeral: true });
            return;
          }
          const product = data.products.find(p => p.id === ticket.productId);
          if (product) product.stock = Number(product.stock) + 1;
          ticket.status = 'cancelled';
          ticket.cancelledBy = interaction.user.id;
          ticket.finishedAt = Date.now();
          saveData();
          await interaction.reply({ content: '🛑 Compra cancelada. O estoque reservado foi devolvido.' });
          const cancelEmbed = new EmbedBuilder()
            .setColor(0xE74C3C)
            .setTitle('🛑 COMPRA CANCELADA')
            .addFields(
              { name: 'Cliente', value: '<@' + ticket.buyerId + '>', inline: true },
              { name: 'Produto', value: ticket.productName, inline: true },
              { name: 'Responsável', value: '<@' + interaction.user.id + '>', inline: true }
            )
            .setTimestamp();
          await sendLog(interaction.guild, cancelEmbed);
          const buyer = await interaction.guild.members.fetch(ticket.buyerId).catch(() => null);
          if (buyer) await buyer.send('Sua compra de **' + ticket.productName + '** foi cancelada. O estoque foi liberado novamente.').catch(() => null);
          return;
        }

        if (ticket.status === 'pending') {
          await interaction.reply({ content: '⚠️ Antes de fechar, aprove a compra com /aprovado ou cancele com /cancelar-compra.', ephemeral: true });
          return;
        }
        await interaction.reply({ content: '🔒 Ticket será fechado em alguns segundos.' });
        await sendLog(interaction.guild, new EmbedBuilder()
          .setColor(0x5865F2)
          .setTitle('🔒 TICKET FECHADO')
          .addFields(
            { name: 'Cliente', value: '<@' + ticket.buyerId + '>', inline: true },
            { name: 'Produto', value: ticket.productName, inline: true },
            { name: 'Fechado por', value: '<@' + interaction.user.id + '>', inline: true }
          )
          .setTimestamp());
        setTimeout(async () => {
          delete data.tickets[interaction.channelId];
          saveData();
          await interaction.channel.delete('Ticket finalizado').catch(() => null);
        }, 5000);
        return;
      }
    }

    if (interaction.isStringSelectMenu()) {
      if (interaction.customId === 'sale_product') {
        const productId = interaction.values[0];
        if (productId === 'none') {
          await interaction.reply({ content: 'A loja ainda não cadastrou produtos.', ephemeral: true });
          return;
        }
        const product = data.products.find(p => p.id === productId);
        if (!product || Number(product.stock) <= 0) {
          await interaction.reply({ content: '❌ Este produto está sem estoque no momento.', ephemeral: true });
          return;
        }
        await openTicket(interaction, product);
        return;
      }

      if (interaction.customId === 'admin_menu') {
        if (!isAdmin(interaction.member)) {
          await interaction.reply({ content: '❌ Sem permissão.', ephemeral: true });
          return;
        }
        const choice = interaction.values[0];
        if (choice === 'product_add') {
          await interaction.showModal(makeModal('modal_product_add', 'Adicionar produto', [
            { id: 'name', label: 'Nome do produto', placeholder: 'Ex.: Bot personalizado' },
            { id: 'price', label: 'Preço (somente número)', placeholder: 'Ex.: 25.00' },
            { id: 'stock', label: 'Quantidade em estoque', placeholder: 'Ex.: 10' }
          ]));
          return;
        }
        if (choice === 'product_stock') {
          await interaction.update({ content: 'Selecione o produto que terá o estoque alterado:', components: [productSelect('admin_stock_product', 'Escolha o produto')] });
          return;
        }
        if (choice === 'product_remove') {
          await interaction.update({ content: 'Selecione o produto que deseja remover:', components: [productSelect('admin_remove_product', 'Escolha o produto')] });
          return;
        }
        if (choice === 'channels') {
          await interaction.showModal(makeModal('modal_channels', 'Configurar canais', [
            { id: 'sales', label: 'ID do canal do painel de vendas', required: false },
            { id: 'logs', label: 'ID do canal de logs', required: false }
          ]));
          return;
        }
        if (choice === 'roles') {
          await interaction.showModal(makeModal('modal_roles', 'Configurar cargos', [
            { id: 'delivery', label: 'ID do cargo entregue após aprovação' },
            { id: 'responsibles', label: 'IDs dos cargos responsáveis (separados por vírgula)', required: false, style: TextInputStyle.Paragraph }
          ]));
          return;
        }
        if (choice === 'category') {
          await interaction.showModal(makeModal('modal_category', 'Categoria dos tickets', [
            { id: 'category', label: 'ID da categoria do Discord', required: false }
          ]));
          return;
        }
        if (choice === 'panel') {
          await interaction.showModal(makeModal('modal_panel', 'Personalizar painel da loja', [
            { id: 'title', label: 'Título', value: data.panel.title },
            { id: 'description', label: 'Descrição', value: data.panel.description, style: TextInputStyle.Paragraph },
            { id: 'image', label: 'URL da imagem (opcional)', value: data.panel.image, required: false },
            { id: 'footer', label: 'Rodapé (opcional)', value: data.panel.footer, required: false }
          ]));
          return;
        }
        if (choice === 'ticket') {
          await interaction.showModal(makeModal('modal_ticket', 'Personalizar ticket', [
            { id: 'title', label: 'Título', value: data.ticket.title },
            { id: 'description', label: 'Descrição', value: data.ticket.description, style: TextInputStyle.Paragraph },
            { id: 'image', label: 'URL da imagem (opcional)', value: data.ticket.image, required: false }
          ]));
          return;
        }
      }

      if (interaction.customId === 'admin_stock_product') {
        const product = data.products.find(p => p.id === interaction.values[0]);
        if (!product) {
          await interaction.reply({ content: 'Produto não encontrado.', ephemeral: true });
          return;
        }
        await interaction.showModal(makeModal('modal_stock_' + product.id, 'Alterar estoque', [
          { id: 'stock', label: 'Novo estoque de ' + product.name, placeholder: 'Ex.: 20' }
        ]));
        return;
      }

      if (interaction.customId === 'admin_remove_product') {
        const productId = interaction.values[0];
        const product = data.products.find(p => p.id === productId);
        if (!product) {
          await interaction.reply({ content: 'Produto não encontrado.', ephemeral: true });
          return;
        }
        data.products = data.products.filter(p => p.id !== productId);
        saveData();
        await interaction.update({ content: '🗑️ Produto **' + product.name + '** removido do catálogo.', components: [] });
        return;
      }
    }

    if (interaction.isModalSubmit()) {
      if (!isAdmin(interaction.member)) {
        await interaction.reply({ content: '❌ Sem permissão.', ephemeral: true });
        return;
      }
      const get = id => interaction.fields.getTextInputValue(id).trim();

      if (interaction.customId === 'modal_product_add') {
        const name = get('name');
        const price = Number(get('price').replace(',', '.'));
        const stock = Number(get('stock'));
        if (!name || !Number.isFinite(price) || price < 0 || !Number.isInteger(stock) || stock < 0) {
          await interaction.reply({ content: '❌ Informe nome, preço válido e estoque inteiro igual ou maior que zero.', ephemeral: true });
          return;
        }
        if (data.products.length >= 25) {
          await interaction.reply({ content: '❌ O menu do Discord permite até 25 produtos. Remova um produto antes de cadastrar outro.', ephemeral: true });
          return;
        }
        data.products.push({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7), name, price, stock });
        saveData();
        await interaction.reply({ content: '✅ Produto **' + name + '** cadastrado com sucesso.', ephemeral: true });
        return;
      }

      if (interaction.customId.startsWith('modal_stock_')) {
        const id = interaction.customId.slice('modal_stock_'.length);
        const product = data.products.find(p => p.id === id);
        const stock = Number(get('stock'));
        if (!product || !Number.isInteger(stock) || stock < 0) {
          await interaction.reply({ content: '❌ Estoque inválido ou produto não encontrado.', ephemeral: true });
          return;
        }
        product.stock = stock;
        saveData();
        await interaction.reply({ content: '✅ Estoque de **' + product.name + '** atualizado para **' + stock + '**.', ephemeral: true });
        return;
      }

      if (interaction.customId === 'modal_channels') {
        const sales = get('sales');
        const logs = get('logs');
        data.salesChannelId = sales;
        data.logChannelId = logs;
        saveData();
        await interaction.reply({ content: '✅ Canais salvos. Confira se os IDs informados pertencem a canais deste servidor.', ephemeral: true });
        return;
      }

      if (interaction.customId === 'modal_roles') {
        data.deliveryRoleId = get('delivery');
        data.responsibleRoleIds = get('responsibles').split(',').map(x => x.trim()).filter(Boolean);
        saveData();
        await interaction.reply({ content: '✅ Cargos salvos. Verifique se o cargo do bot está acima dos cargos que ele precisa entregar.', ephemeral: true });
        return;
      }

      if (interaction.customId === 'modal_category') {
        data.ticketCategoryId = get('category');
        saveData();
        await interaction.reply({ content: '✅ Categoria salva. Informe o ID de uma categoria de texto válida.', ephemeral: true });
        return;
      }

      if (interaction.customId === 'modal_panel') {
        data.panel = { title: get('title'), description: get('description'), image: get('image'), footer: get('footer') };
        saveData();
        await interaction.reply({ content: '✅ Personalização do painel salva. Publique novamente com /painel-vendas para atualizar a mensagem.', ephemeral: true });
        return;
      }

      if (interaction.customId === 'modal_ticket') {
        data.ticket = { title: get('title'), description: get('description'), image: get('image') };
        saveData();
        await interaction.reply({ content: '✅ Personalização dos tickets salva.', ephemeral: true });
        return;
      }
    }
  } catch (error) {
    console.error('Erro na interação:', error);
    const message = '❌ Ocorreu um erro ao executar essa ação. Verifique as permissões do bot e os dados configurados.';
    if (interaction.isRepliable()) {
      if (interaction.deferred || interaction.replied) {
        await interaction.followUp({ content: message, ephemeral: true }).catch(() => null);
      } else {
        await interaction.reply({ content: message, ephemeral: true }).catch(() => null);
      }
    }
  }
});

(async () => {
  try {
    await registerCommands();
    await client.login(TOKEN);
  } catch (error) {
    console.error('Falha ao iniciar o bot:', error);
    process.exit(1);
  }
})();
