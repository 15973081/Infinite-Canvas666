(() => {
  function decorate(bubble, message) {
    if (message?.role !== 'assistant') return;
    const note=document.createElement('small');note.className='chat-cost-note';
    note.textContent=message.credit_settled==null?'无积分结算记录':'实扣 '+message.credit_settled+' 积分';
    bubble.append(note);
  }
  window.ChatCost={decorate};
})();
