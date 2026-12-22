module unsigned_compare(input wire [3:0] sample, output wire negative);
    assign negative = sample < 0;
endmodule
