// Modelos de mensagem prontos para enviar à Meta (Definições → WhatsApp Business → Modelos).
// Servem sobretudo para a PRIMEIRA mensagem (fora da janela de 24 horas). O utilizador revê e edita
// antes de enviar; {{1}} é o nome do cliente e {{2}} o nome da empresa, com exemplos para a Meta.
// Os de marketing levam "Responda SAIR" no rodapé (o remarketing respeita o SAIR).
import type { NewTemplate } from '../../services/api/whatsapp-business';

export interface TemplatePreset {
  id: string;
  title: string;
  template: NewTemplate;
}

const SAIR = 'Responda SAIR para não receber mensagens';

export const TEMPLATE_PRESETS: TemplatePreset[] = [
  {
    id: 'primeiro_contacto',
    title: 'Primeiro contacto',
    template: {
      name: 'primeiro_contacto',
      category: 'MARKETING',
      language: 'pt_PT',
      header: '',
      body: 'Olá {{1}}! Fala a equipa da {{2}}. Recebemos o seu contacto e gostávamos de o ajudar a encontrar a melhor opção para si. Podemos conversar por aqui?',
      examples: ['Ana', 'Loja Bela'],
      footer: SAIR,
      buttons: [{ type: 'QUICK_REPLY', text: 'Sim, quero saber mais' }, { type: 'QUICK_REPLY', text: 'Agora não' }],
    },
  },
  {
    id: 'pedido_chamada',
    title: 'Pedir autorização para ligar',
    template: {
      name: 'pedido_chamada',
      category: 'MARKETING',
      language: 'pt_PT',
      header: '',
      body: 'Olá {{1}}! Somos da {{2}}. Gostaríamos de lhe ligar pelo WhatsApp para lhe apresentar {{3}}. Autoriza a chamada?',
      examples: ['Ana', 'Loja Bela', 'a nossa nova coleção'],
      footer: '',
      buttons: [],
      call_permission: true,
    },
  },
  {
    id: 'confirmar_chamada',
    title: 'Ligar sobre um pedido',
    template: {
      name: 'confirmar_chamada',
      category: 'UTILITY',
      language: 'pt_PT',
      header: '',
      body: 'Olá {{1}}, precisamos de falar consigo sobre {{2}}. Autorize a chamada abaixo e ligamos-lhe pelo WhatsApp.',
      examples: ['Ana', 'a sua encomenda 1234'],
      footer: '',
      buttons: [],
      call_permission: true,
    },
  },
  {
    id: 'seguimento_interesse',
    title: 'Seguimento de interesse',
    template: {
      name: 'seguimento_interesse',
      category: 'MARKETING',
      language: 'pt_PT',
      header: '',
      body: 'Olá {{1}}, obrigado pelo seu interesse em {{2}}. Ficou com alguma dúvida? Estamos por aqui para ajudar.',
      examples: ['Ana', 'o plano anual'],
      footer: SAIR,
      buttons: [{ type: 'QUICK_REPLY', text: 'Tenho uma dúvida' }, { type: 'QUICK_REPLY', text: 'Quero avançar' }],
    },
  },
  {
    id: 'retomar_conversa',
    title: 'Retomar a conversa',
    template: {
      name: 'retomar_conversa',
      category: 'MARKETING',
      language: 'pt_PT',
      header: '',
      body: 'Olá {{1}}, ainda tem interesse em {{2}}? Se quiser, continuamos a conversa por aqui.',
      examples: ['Ana', 'a nossa proposta'],
      footer: SAIR,
      buttons: [{ type: 'QUICK_REPLY', text: 'Sim, continuar' }, { type: 'QUICK_REPLY', text: 'Já não preciso' }],
    },
  },
  {
    id: 'lembrete_marcacao',
    title: 'Lembrete de marcação',
    template: {
      name: 'lembrete_marcacao',
      category: 'UTILITY',
      language: 'pt_PT',
      header: '',
      body: 'Olá {{1}}, lembramos a sua marcação para {{2}}. Confirme ou peça para remarcar.',
      examples: ['Ana', 'amanhã às 10:00'],
      footer: '',
      buttons: [{ type: 'QUICK_REPLY', text: 'Confirmo' }, { type: 'QUICK_REPLY', text: 'Preciso de remarcar' }],
    },
  },
];
