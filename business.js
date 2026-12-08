// ============================================================================================
//  YOUR BUSINESS. This is the one file you edit.
//
//  Everything below is a made-up example ("Acme Plumbing"). Replace it with your own business.
//  The bot only says what is written here, so the more useful facts you add, the better it answers.
//  After editing, run `npx wrangler deploy` again.
// ============================================================================================

export const BUSINESS = {
  // Your business name, as visitors know it.
  name: 'Acme Plumbing',

  // Where visitors can reach you if the chat can't help (shown when something goes wrong).
  contactEmail: 'hello@example.com',

  // Extra house rules for the bot, one per line. Leave empty if you have none.
  rules: `
- Reply in the language the visitor writes in.
- For a burst pipe, gas smell or flooding, tell the visitor to call the emergency line straight away, before anything else.
`,

  // Everything the bot may tell visitors: services, prices you're happy to share, opening hours,
  // service area, contact details, FAQs, links to your pages. Plain text or simple markdown.
  // Write links as [words](/path) for your own pages, or [words](https://...) for other sites.
  knowledge: `
# About us
- Acme Plumbing is an EXAMPLE business used to show how this chatbot works. It is not real.
- Family-run plumbing company serving Springfield and nearby towns since 2010.
- Licensed and insured. All work comes with a 12-month workmanship guarantee.

# Services
- Leak detection and repair
- Blocked drains and toilets
- Hot water systems: repair and replacement
- Bathroom and kitchen plumbing for renovations
- 24/7 emergency call-outs

# Prices
- Call-out fee: $90 on weekdays, $150 at night, on weekends and public holidays.
- Every other job is quoted on site, free of charge, before any work starts.

# Hours and area
- Office hours: Monday to Friday, 8am to 5pm.
- Emergency line, 24/7: (555) 010-0199.
- We cover Springfield, Shelbyville and Capital City.

# Contact
- Email: hello@example.com
- Phone: (555) 010-0100
- Book a visit online: [booking page](/book)

# Common questions
- Do you give free quotes? Yes, on site, before any work starts.
- How fast can you come? Usually the same day for emergencies. For other jobs the office confirms a time.
- Which payment methods do you take? Card, bank transfer and cash.
`,

  // How the chat window looks and what it says. Every field is optional.
  widget: {
    title: 'Acme Plumbing',
    subtitle: 'AI assistant · usually instant',
    launcherLabel: 'Chat with us',
    greeting: "Hi! I'm the Acme Plumbing assistant. Ask me about our services, prices or opening hours.",
    suggestions: ['What does a call-out cost?', 'Do you cover my area?', 'I need a quote'],
    placeholder: 'Type your question…',
    note: 'AI assistant. It can make mistakes.',
    sentNote: 'Message sent. We will reply by email.',
    // Colours and shape. Any CSS colour works. Delete a line to keep the default.
    theme: {
      font: 'inherit', // use your site's font
      accent: '#0b5cad', // send button
      launcher: '#0b5cad', // the round "Chat with us" button
      launcherFg: '#ffffff',
      userBubble: '#0b5cad', // the visitor's messages
      userFg: '#ffffff',
      botBubble: '#eef3f9', // the bot's messages
      botFg: '#10233d',
      dot: '#22c55e', // the little "online" dot
      radius: '18px',
    },
  },
};
